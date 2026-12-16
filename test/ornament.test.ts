import { corner, divider, svgSprite, CORNER_SIZE } from "../src/ornament.ts";

function check(name: string, d: string) {
  if (d.length < 50) throw new Error(`${name}: path too short`);
  const nums = d.match(/-?\d+(\.\d+)?/g) ?? [];
  for (const n of nums) if (!Number.isFinite(Number(n))) throw new Error(`${name}: bad number ${n}`);
}
const c = corner();
const d = divider();
check("corner.fill", c.fill);
check("corner.line", c.line);
check("divider.fill", d.fill);
check("divider.line", d.line);
if (corner().fill !== c.fill) throw new Error("corner must be deterministic");
// 角饰的填充形状应落在 CORNER_SIZE 方框附近（留一点余量）
for (const m of c.fill.matchAll(/[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g)) {
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (x < -6 || y < -6 || x > CORNER_SIZE + 10 || y > CORNER_SIZE + 10) throw new Error(`corner out of box: ${x},${y}`);
}
const sprite = svgSprite();
if (!sprite.includes('id="orn-corner"') || !sprite.includes('id="orn-divider"')) throw new Error("sprite ids");
console.log("ornament tests passed");
