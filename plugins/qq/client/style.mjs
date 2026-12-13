/**
 * QQ 工作台的视觉单源。
 *
 * 设计约束（评审定稿的方案 A）：
 *   · 只有一处强调色（主题 `--accent`），其余全靠灰阶与层次；
 *   · 区块之间不画边框，用留白 + 两级极浅面（surface/raised）分层；
 *   · 弹窗是居中玻璃浮层（backdrop-filter），遮罩只做轻模糊，不压暗成黑屏；
 *   · 叠层只在这里写一次层号，落在宿主静态浮层上限（10000）之下，与同侪插件一致。
 *
 * 类名沿用改造前的 `qq-*` 钩子（`.qq-ws-input` / `.qq-cfg-appid` / `.qq-metric-*` …），
 * so：逻辑不动，只换皮。
 */

export const QQ_STYLE_ID = "qq-workbench-style";

export const QQ_CSS = `
/* ── 本地令牌：只包一层语义名，取值全部落回主题变量，明暗主题自动跟随 ── */
.qq-scope {
  --qq-z: 1000;                       /* 低于宿主静态浮层上限 */
  --qq-radius-xl: 28px;
  --qq-radius-lg: 18px;
  --qq-radius-md: 14px;
  --qq-radius-sm: 10px;
  --qq-ink: var(--text, #eef1f5);
  --qq-ink-dim: var(--text-dim, color-mix(in oklab, var(--text) 62%, transparent));
  --qq-ink-faint: var(--text-faint, color-mix(in oklab, var(--text) 40%, transparent));
  --qq-surface: color-mix(in oklab, var(--bg-elev, var(--bg, #171a21)) 76%, transparent);
  --qq-surface-1: color-mix(in oklab, var(--text) 5%, transparent);
  --qq-surface-2: color-mix(in oklab, var(--text) 8%, transparent);
  --qq-glass: blur(42px) saturate(1.55);
  --qq-ease: cubic-bezier(.22, .61, .36, 1);

  color: var(--qq-ink);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}

.qq-panel {
  position: relative;
  outline: none;
  display: flex;
  flex-direction: column;
  /* 宽度按**视口**算，不按父级：bare 外壳的 .modal 是 width:auto（收缩包裹），
     只要里面有一个不肯收缩的块，整个弹窗就会被撑到超过视口，居中之后左右一起被切
     ——这就是「有对话记录时工作台跑偏」的根因。 */
  width: min(880px, calc(100vw - 32px));
  max-height: min(760px, calc(100vh - 32px));
  border-radius: var(--qq-radius-xl);
  background: var(--qq-surface);
  backdrop-filter: var(--qq-glass);
  -webkit-backdrop-filter: var(--qq-glass);
  box-shadow:
    0 40px 90px -30px color-mix(in oklab, #000 72%, transparent),
    0 2px 8px color-mix(in oklab, #000 22%, transparent),
    inset 0 1px 0 color-mix(in oklab, var(--text) 12%, transparent);
  animation: qq-rise 300ms var(--qq-ease) both;
  overflow: hidden;
}
@keyframes qq-fade { from { opacity: 0 } }
@keyframes qq-rise { from { opacity: 0; transform: translateY(14px) scale(.985) } }
@keyframes qq-sheet-up { from { opacity: 0; transform: translateY(18px) } }

/* ── 头部 ── */
.qq-head {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 24px 32px 16px;
  flex: none;
}
.qq-avatar {
  width: 44px; height: 44px;
  flex: none;
  border-radius: 13px;
  display: grid; place-items: center;
  background: var(--accent);
  color: var(--accent-contrast, #fff);
  box-shadow: 0 10px 24px -14px color-mix(in oklab, var(--accent) 90%, transparent);
}
.qq-avatar svg { width: 22px; height: 22px; }
.qq-head-main { flex: 1; min-width: 0; }
.qq-title { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: -.01em; }
.qq-sub {
  margin-top: 3px;
  font-size: 12.5px;
  color: var(--qq-ink-dim);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qq-status-badge {
  display: inline-flex; align-items: center; gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  background: var(--qq-surface-1);
  font-size: 12px;
  color: var(--qq-ink-dim);
  white-space: nowrap;
}
.qq-status-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.qq-iconbtn {
  width: 32px; height: 32px; flex: none;
  display: grid; place-items: center;
  border: 0; border-radius: var(--qq-radius-sm);
  background: transparent;
  color: var(--qq-ink-dim);
  cursor: pointer;
  font-size: 15px; line-height: 1;
  transition: background 200ms var(--qq-ease), color 200ms var(--qq-ease);
}
.qq-iconbtn:hover { background: var(--qq-surface-1); color: var(--qq-ink); }

/* ── 滚动主体 ── */
.qq-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px 32px 24px;
  display: flex;
  flex-direction: column;
  gap: 28px;
  mask-image: linear-gradient(to bottom, transparent 0, #000 12px, #000 calc(100% - 20px), transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 12px, #000 calc(100% - 20px), transparent 100%);
}

/* ── 原子件 ── */
.qq-stat-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
.qq-stat { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.qq-k { font-size: 11.5px; letter-spacing: .02em; color: var(--qq-ink-faint); }
.qq-num { font-size: 24px; font-weight: 620; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.qq-num.text { font-size: 17px; padding-top: 4px; }

.qq-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  height: 38px; padding: 0 16px;
  border: 0; border-radius: var(--qq-radius-sm);
  background: var(--qq-surface-1);
  color: var(--qq-ink);
  font: inherit; font-size: 13px; font-weight: 550;
  cursor: pointer;
  transition: background 200ms var(--qq-ease), transform 200ms var(--qq-ease);
}
.qq-btn:hover { background: var(--qq-surface-2); }
.qq-btn:active { transform: translateY(1px); }
.qq-btn:disabled { opacity: .55; cursor: default; transform: none; }
.qq-btn.primary {
  background: var(--accent);
  color: var(--accent-contrast, #fff);
  box-shadow: 0 12px 26px -16px color-mix(in oklab, var(--accent) 95%, transparent);
}
.qq-btn.primary:hover { background: color-mix(in oklab, var(--accent) 88%, #fff); }
.qq-btn.ghost { background: transparent; color: var(--qq-ink-dim); padding: 0 12px; }
.qq-btn.ghost:hover { background: var(--qq-surface-1); color: var(--qq-ink); }
.qq-btn.sm { height: 30px; font-size: 12px; padding: 0 11px; border-radius: 8px; }
.qq-btn svg { width: 15px; height: 15px; flex: none; }

.qq-section-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 16px;
  margin-bottom: 10px;
}
.qq-h2 { margin: 0; font-size: 13px; font-weight: 600; }
.qq-hint { font-size: 12px; color: var(--qq-ink-faint); }

.qq-eyebrow { font-size: 11px; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--qq-ink-faint); }
.qq-muted { font-size: 12.5px; line-height: 1.65; color: var(--qq-ink-dim); }
.qq-faint { font-size: 12px; line-height: 1.6; color: var(--qq-ink-faint); }

/* ── 扫码卡 ── */
.qq-qr-card {
  display: flex; align-items: flex-start; gap: 24px;
}
.qq-qr-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.qq-qr-body .qq-qr-frame {
  order: -1;
  width: 156px; height: 156px;
  flex: none;
  display: grid; place-items: center;
  padding: 10px;
  border-radius: var(--qq-radius-md);
  background: #fff;
  box-shadow: 0 16px 40px -24px color-mix(in oklab, #000 60%, transparent);
}
.qq-qr-body .qq-qr-frame svg { width: 100%; height: 100%; display: block; }
.qq-qr-row { display: flex; align-items: flex-start; gap: 24px; }
.qq-qr-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.qq-qr-actions { display: flex; gap: 8px; flex-wrap: wrap; padding-top: 4px; }
.qq-qr-link { font-size: 11.5px; color: var(--qq-ink-faint); overflow-wrap: anywhere; }
.qq-qr-link a { color: var(--accent); text-decoration: none; }
.qq-qr-link a:hover { text-decoration: underline; }

/* ── 最近对话 ── */
.qq-blocked-card {
  padding: 12px 14px;
  border-radius: var(--qq-radius-md);
  background: var(--qq-surface-1);
}
.qq-blocked-list { display: flex; flex-direction: column; }
.qq-blocked-list > div { min-width: 0; }
.qq-blocked-list code { font-size: 12px; color: var(--qq-ink-dim); }

.qq-recent-list { display: flex; flex-direction: column; }.qq-recent-list > div {
  display: flex; align-items: center; gap: 12px;
  padding: 11px 4px;
  border-radius: var(--qq-radius-md);
  min-width: 0;
  transition: background 200ms var(--qq-ease);
}
.qq-recent-list > div:hover { background: var(--qq-surface-1); }

/* 最近对话行：小屏/长 openid/长路径都必须能收缩。
   以前这里是行内 min-width:200px + nowrap，宽度下限把 bare 弹窗顶宽 → 面板跑偏。 */
.qq-recent-item { justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.qq-recent-main { flex: 1 1 240px; min-width: 0; }
.qq-recent-meta {
  display: flex; align-items: center; gap: 8px;
  font-size: 11px; color: var(--text-faint);
  margin-bottom: 4px; min-width: 0; overflow: hidden;
}
/* 三段（openid · 时间 · 会话）各自省略，谁也不许把行撑宽 */
.qq-recent-meta > * { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qq-recent-meta code { max-width: 42%; }
.qq-recent-text {
  font-size: 12.5px; color: var(--text-dim);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* ── 底栏 ── */
.qq-foot {
  flex: none;
  display: flex; align-items: center; gap: 8px;
  padding: 16px 32px;
}

/* ── 设置抽屉（弹窗底部滑出，不再另开一层浮层） ── */
.qq-panel-settings {
  position: absolute;
  left: 0; right: 0; bottom: 0;
  max-height: calc(100% - 10px);
  display: none;
  flex-direction: column;
  border-radius: var(--qq-radius-xl) var(--qq-radius-xl) 0 0;
  background: color-mix(in oklab, var(--bg-elev, var(--bg, #171a21)) 96%, transparent);
  backdrop-filter: var(--qq-glass);
  -webkit-backdrop-filter: var(--qq-glass);
  box-shadow: 0 -80px 120px -40px color-mix(in oklab, #000 60%, transparent), 0 -8px 24px -12px color-mix(in oklab, #000 40%, transparent),
    inset 0 1px 0 color-mix(in oklab, var(--text) 12%, transparent);
  animation: qq-sheet-up 240ms var(--qq-ease) both;
  z-index: 2;
}
.qq-sheet-grab {
  width: 38px; height: 4px; flex: none;
  margin: 10px auto 0;
  border-radius: 999px;
  background: var(--qq-surface-2);
}
.qq-sheet-head {
  display: flex; align-items: center; gap: 12px;
  padding: 18px 24px 12px;
  flex: none;
}
.qq-sheet-head .qq-h2 { font-size: 14px; }
.qq-sheet-body {
  flex: 1; min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 24px 24px;
  display: flex; flex-direction: column; gap: 22px;
}
.qq-sheet-foot {
  flex: none;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 12px 24px 18px;
}
.qq-sheet-foot .qq-sheet-actions { display: flex; gap: 8px; }

/* 表单：无边框，靠表面层级 */
.qq-field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.qq-field > label { font-size: 12px; color: var(--qq-ink-dim); }
.qq-input {
  display: flex; align-items: center; gap: 10px;
  min-height: 38px;
  padding: 0 12px;
  border-radius: var(--qq-radius-sm);
  background: var(--qq-surface-1);
  transition: background 200ms var(--qq-ease), box-shadow 200ms var(--qq-ease);
  min-width: 0;
}
.qq-input:focus-within { background: var(--qq-surface-2); box-shadow: 0 0 0 1.5px var(--accent); }
.qq-input input, .qq-input select, .qq-input textarea {
  flex: 1; min-width: 0;
  border: 0; outline: 0; background: none;
  color: inherit; font: inherit;
}
.qq-input textarea { resize: vertical; padding: 9px 0; min-height: 62px; }
.qq-input input::placeholder, .qq-input textarea::placeholder { color: var(--qq-ink-faint); }
.qq-input .qq-input-trail { flex: none; font-size: 11.5px; color: var(--qq-ink-faint); }
.qq-input-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.qq-input-row > .qq-input { flex: 2; min-width: 200px; }
.qq-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }

.qq-toggle-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
.qq-toggle-row input[type="checkbox"] {
  width: 16px; height: 16px; flex: none; accent-color: var(--accent); cursor: pointer; margin: 0;
}
.qq-toggle-row label { font-size: 12.5px; cursor: pointer; user-select: none; }
.qq-toggle-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.qq-toggle-copy .qq-faint { font-size: 11.5px; }

.qq-guide { display: flex; flex-direction: column; gap: 7px; }
.qq-guide-step { display: flex; gap: 10px; font-size: 12.5px; line-height: 1.65; color: var(--qq-ink-dim); }
.qq-guide-n {
  flex: none; width: 18px; height: 18px; margin-top: 1px;
  display: grid; place-items: center;
  border-radius: 50%;
  background: var(--qq-surface-2);
  font-size: 10.5px; font-weight: 600; color: var(--qq-ink-dim);
}
.qq-guide a { color: var(--accent); text-decoration: none; }
.qq-guide a:hover { text-decoration: underline; }
.qq-voice-error { font-size: 12px; color: var(--red, #ef4444); overflow-wrap: anywhere; }
.qq-voice-error:empty { display: none; }

/* ── 收起态：面板里只留一张“重新打开”的卡片 ── */
.qq-launcher {
  height: 100%;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  box-sizing: border-box;
}
.qq-launcher-card {
  display: flex; align-items: center; gap: 14px;
  padding: 18px 20px;
  border-radius: var(--qq-radius-lg);
  background: var(--qq-surface-1);
  max-width: 420px;
}
.qq-launcher-card .qq-head-main { min-width: 0; }

/* 长文本 / 路径防溢出 */
.qq-panel, .qq-panel * { min-width: 0; }
.qq-wrap { overflow-wrap: anywhere; word-break: break-word; }

@media (max-width: 720px) {
  .qq-head { padding: 18px 20px 12px; }
  .qq-body { padding: 6px 20px 18px; gap: 22px; }
  .qq-foot { padding: 12px 20px; }
  .qq-sheet-head, .qq-sheet-foot { padding-left: 18px; padding-right: 18px; }
  .qq-sheet-body { padding-left: 18px; padding-right: 18px; }
  .qq-stat-row { gap: 16px; }
  .qq-qr-row { flex-direction: column; }
  .qq-qr-body .qq-qr-frame { width: 132px; height: 132px; }
}

@media (prefers-reduced-motion: reduce) {
  .qq-panel, .qq-panel-settings { animation: none; }
}
`;

/** 幂等注入：多次挂载/卸载只保留一份样式。 */
export function ensureQqStyles() {
	if (typeof document === "undefined") return;
	if (document.getElementById(QQ_STYLE_ID)) return;
	const style = document.createElement("style");
	style.id = QQ_STYLE_ID;
	style.textContent = QQ_CSS;
	document.head.appendChild(style);
}
