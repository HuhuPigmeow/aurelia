// Release 下不弹出控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;

static STARTUP_FILE: OnceLock<String> = OnceLock::new();

/// 启动时命令行里带的文件（双击 .alp/.brp 打开时会传进来）
#[tauri::command]
fn initial_file() -> Option<String> {
    STARTUP_FILE.get().cloned()
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[cfg(windows)]
mod win_dialog {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_EXPLORER: u32 = 0x0008_0000;

    #[repr(C)]
    pub struct OpenFileNameW {
        pub l_struct_size: u32,
        pub hwnd_owner: isize,
        pub h_instance: isize,
        pub lpstr_filter: *const u16,
        pub lpstr_custom_filter: *mut u16,
        pub n_max_cust_filter: u32,
        pub n_filter_index: u32,
        pub lpstr_file: *mut u16,
        pub n_max_file: u32,
        pub lpstr_file_title: *mut u16,
        pub n_max_file_title: u32,
        pub lpstr_initial_dir: *const u16,
        pub lpstr_title: *const u16,
        pub flags: u32,
        pub n_file_offset: u16,
        pub n_file_extension: u16,
        pub lpstr_def_ext: *const u16,
        pub l_cust_data: isize,
        pub lpfn_hook: usize,
        pub lp_template_name: *const u16,
        pub pv_reserved: *mut c_void,
        pub dw_reserved: u32,
        pub flags_ex: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetSaveFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn CommDlgExtendedError() -> u32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_utf16().collect();
        v.push(0);
        v
    }

    pub fn save_file_dialog(
        hwnd_owner: isize,
        default_name: &str,
        ext: &str,
        filter_label: &str,
        initial_dir: Option<&str>,
    ) -> Result<Option<String>, String> {
        let filter_raw = format!("{filter_label} (*.{ext})\0*.{ext}\0All Files (*.*)\0*.*\0\0");
        let filter: Vec<u16> = filter_raw.encode_utf16().collect();
        let def_ext = to_wide_nul(ext);

        let mut file_buf = vec![0u16; 32768];
        let name_units: Vec<u16> = default_name.encode_utf16().collect();
        let copy_len = name_units.len().min(file_buf.len() - 1);
        file_buf[..copy_len].copy_from_slice(&name_units[..copy_len]);

        let dir_wide = initial_dir
            .filter(|d| !d.is_empty() && Path::new(d).is_dir())
            .map(|d| std::ffi::OsStr::new(d).encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>());

        let mut ofn = OpenFileNameW {
            l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
            hwnd_owner,
            h_instance: 0,
            lpstr_filter: filter.as_ptr(),
            lpstr_custom_filter: null_mut(),
            n_max_cust_filter: 0,
            n_filter_index: 1,
            lpstr_file: file_buf.as_mut_ptr(),
            n_max_file: file_buf.len() as u32,
            lpstr_file_title: null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: dir_wide.as_ref().map_or(null(), |v| v.as_ptr()),
            lpstr_title: null(),
            flags: OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: def_ext.as_ptr(),
            l_cust_data: 0,
            lpfn_hook: 0,
            lp_template_name: null(),
            pv_reserved: null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        unsafe {
            let hr = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED);
            let ok = GetSaveFileNameW(&mut ofn);
            let err = if ok == 0 { CommDlgExtendedError() } else { 0 };
            if hr >= 0 {
                CoUninitialize();
            }
            if ok != 0 {
                let end = file_buf.iter().position(|&c| c == 0).unwrap_or(file_buf.len());
                Ok(Some(String::from_utf16_lossy(&file_buf[..end])))
            } else if err == 0 {
                Ok(None)
            } else {
                Err(format!("Save dialog failed (0x{err:x})"))
            }
        }
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut quad = [0u8; 4];
    let mut pads = 0u8;
    let mut len = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if len == 4 {
            return Err("Invalid base64 data".into());
        }
        if b == b'=' {
            if len < 2 {
                return Err("Invalid base64 padding".into());
            }
            pads += 1;
            quad[len] = 0;
        } else {
            if pads > 0 {
                return Err("Invalid base64 padding".into());
            }
            quad[len] = val(b).ok_or_else(|| format!("Invalid base64 character: {}", b as char))?;
        }
        len += 1;
        if len == 4 {
            out.push((quad[0] << 2) | (quad[1] >> 4));
            if pads < 2 {
                out.push((quad[1] << 4) | (quad[2] >> 2));
            }
            if pads < 1 {
                out.push((quad[2] << 6) | quad[3]);
            }
            if pads > 0 {
                return Ok(out);
            }
            len = 0;
            pads = 0;
        }
    }
    if len != 0 {
        return Err("Truncated base64 data".into());
    }
    Ok(out)
}

#[tauri::command]
async fn pick_save_path(
    window: tauri::Window,
    default_name: String,
    ext: String,
    filter_label: String,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let hwnd_owner = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        tauri::async_runtime::spawn_blocking(move || {
            win_dialog::save_file_dialog(
                hwnd_owner,
                &default_name,
                &ext,
                &filter_label,
                initial_dir.as_deref(),
            )
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (window, default_name, ext, filter_label, initial_dir);
        Ok(None)
    }
}

#[tauri::command]
async fn write_file_chunk(path: String, data_b64: String, append: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_base64(&data_b64)?;
        let p = Path::new(&path);
        let mut file = if append {
            OpenOptions::new().create(true).append(true).open(p)
        } else {
            File::create(p)
        }
        .map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 把 .alp / .brp 关联到本程序，文件在资源管理器里就显示软件图标、双击能打开
#[cfg(windows)]
fn register_file_association() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().replace('/', "\\");
    let prog = "Aurelia.Project.1";
    let add = |args: &[&str]| {
        let mut cmd = Command::new("reg.exe");
        cmd.arg("add");
        for a in args {
            cmd.arg(a);
        }
        cmd.arg("/f");
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.output();
    };
    // 老后缀 .brp：已经有别的程序占着关联就不动它，只保证本程序能打开它
    let brp_taken = Command::new("reg.exe")
        .args(["query", r"HKCU\Software\Classes\.brp"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    for ext in if brp_taken { vec![".alp"] } else { vec![".alp", ".brp"] } {
        add(&[&format!(r"HKCU\Software\Classes\{ext}"), "/ve", "/d", prog]);
    }
    add(&[r"HKCU\Software\Classes\Aurelia.Project.1", "/ve", "/d", "Aurelia Project"]);
    add(&[r"HKCU\Software\Classes\Aurelia.Project.1\DefaultIcon", "/ve", "/d", &format!("\"{exe}\",0")]);
    add(&[
        r"HKCU\Software\Classes\Aurelia.Project.1\shell\open\command",
        "/ve",
        "/d",
        &format!("\"{exe}\" \"%1\""),
    ]);
}

fn main() {
    if let Some(arg) = std::env::args().nth(1) {
        let lower = arg.to_ascii_lowercase();
        if (lower.ends_with(".alp") || lower.ends_with(".brp")) && std::path::Path::new(&arg).is_file() {
            let _ = STARTUP_FILE.set(arg);
        }
    }
    #[cfg(windows)]
    register_file_association();

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            initial_file,
            read_text_file,
            pick_save_path,
            write_file_chunk
        ])
        .run(tauri::generate_context!())
        .expect("error while running Aurelia");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decode_variants() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64("Zm9v").unwrap(), b"foo");
        assert_eq!(decode_base64(" Zm9v\nYmFy ").unwrap(), b"foobar");
        assert_eq!(decode_base64("+/8=").unwrap(), &[0xfb, 0xff]);
        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("ab=c").is_err());
        assert!(decode_base64("a===").is_err());
        assert!(decode_base64("****").is_err());
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn openfilenamew_size_x64() {
        assert_eq!(std::mem::size_of::<win_dialog::OpenFileNameW>(), 152);
    }
}
