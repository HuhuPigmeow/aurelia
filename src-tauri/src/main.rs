// Release 下不弹出控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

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
        .invoke_handler(tauri::generate_handler![initial_file, read_text_file])
        .run(tauri::generate_context!())
        .expect("error while running Aurelia");
}
