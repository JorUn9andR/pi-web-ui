import { createPluginI18n, esc } from "@pi-web-ui/plugin-sdk/client";
import { DICT } from "./i18n.mjs";
import { ensureQqStyles } from "./style.mjs";

/** 品牌图标（内联单源：头部与收起态共用，禁 emoji）。 */
const QQ_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6.5 6.5 0 0 0-4.9 10.8c.7.8.9 1.7.7 2.6l-.4 1.9h9.2l-.4-1.9c-.2-.9 0-1.8.7-2.6A6.5 6.5 0 0 0 12 3Z"/><path d="M9.6 8.7h.01M14.4 8.7h.01"/><path d="M8.4 21h7.2"/></svg>`;

/** 面板文案：语言解析 / 回退 / 插值都在 SDK 里，这里只按当前界面语言取词。禁自建语言偏好，只跟宿主全局语言。 */
const i18n = createPluginI18n(DICT);
const t = (key, params) => i18n.t(key, params);

/** 二维码渲染器按需加载（vendored qrcode.js，与 wechat-ilink / bili-scroll 同一份文件）。 */
let qrFactoryPromise = null;
function loadQrFactory() {
	if (!qrFactoryPromise) {
		qrFactoryPromise = import("./vendor/qrcode.js?v=1").then(
			(m) => m.default,
			() => null,
		);
	}
	return qrFactoryPromise;
}

/** 语言切换时就地重渲染静态文案（输入值与监听保留，动态区由 refresh() 重画）。 */
function applyStaticTexts(root) {
	const scope = root ?? document;
	scope.querySelectorAll("[data-i18n]").forEach((n) => {
		const k = n.getAttribute("data-i18n");
		if (k) n.textContent = t(k);
	});
	scope.querySelectorAll("[data-i18n-ph]").forEach((n) => {
		const k = n.getAttribute("data-i18n-ph");
		if (k) n.setAttribute("placeholder", t(k));
	});
	scope.querySelectorAll("[data-i18n-title]").forEach((n) => {
		const k = n.getAttribute("data-i18n-title");
		if (k) n.setAttribute("title", t(k));
	});
}

/** 指令词表本身是数据（/help、1/cwd…），只有方括号里的参数提示随界面语言变化。 */
const cmdCode = (token) => `<code>${esc(token)}</code>`;
/** 路径展示沿用原生 code 标签样式（数据由宿主/配置提供）。 */
const codeTag = (text) => `<code style="background:var(--bg-elev2);padding:2px 6px;border-radius:4px;">${text}</code>`;
function quickCmdGuide() {
	return t("quickCmdBody", {
		slash: cmdCode("/"),
		help: cmdCode("/help"),
		cwd: cmdCode(t("cmdCwd")),
		new: cmdCode(t("cmdNew")),
		status: cmdCode(t("cmdStatus")),
		model: cmdCode(t("cmdModel")),
		thinking: cmdCode(t("cmdThinking")),
		plan: cmdCode(t("cmdPlan")),
		compact: cmdCode(t("cmdCompact")),
		stop: cmdCode(t("cmdStop")),
	});
}

const ACTION_SET_WORKSPACE = "qq:set-workspace";

let panelSendSink = null;
let pendingWorkspace = null;

function requestSetWorkspace(path) {
	const clean = String(path ?? "").trim();
	if (!clean) return;
	if (panelSendSink) {
		panelSendSink({ type: "set_workspace", workspace: clean });
		return;
	}
	pendingWorkspace = clean;
}

function onSetWorkspaceAction(_itemId, _value, target) {
	const path = target?.id !== undefined && target?.id !== null ? String(target.id).trim() : "";
	if (!path) return;
	requestSetWorkspace(path);
}

function whenBridge(fn, tries = 40) {
	const bridge = globalThis.window?.__piWebUiHost;
	if (bridge && typeof bridge === "object") {
		fn(bridge);
		return;
	}
	if (tries <= 0) return;
	setTimeout(() => whenBridge(fn, tries - 1), 250);
}

whenBridge((bridge) => {
	try {
		bridge.onUiAction?.(ACTION_SET_WORKSPACE, onSetWorkspaceAction);
	} catch {}
});

export default {
	async mount(el, ctx) {
		// 首帧：显式读取宿主全局语言（SDK 内部同样以 locale.current() 为单源）
		try {
			globalThis.window?.__piWebUiHost?.locale?.current?.();
		} catch {}
		ensureQqStyles();
		let ridSeq = 0;
		const pendingReplies = new Map();
		let offData = null;
		let offLocale = null;

		el.innerHTML = `
			<!-- 收起态：工作区面板里只留一张重新打开的卡片 -->
			<div class="qq-launcher" hidden>
				<div class="qq-launcher-card">
					<div class="qq-avatar" aria-hidden="true">${QQ_ICON}</div>
					<div class="qq-head-main">
						<div class="qq-title" data-i18n="workbenchTitle">${esc(t("workbenchTitle"))}</div>
						<div class="qq-faint" data-i18n="launcherHint">${esc(t("launcherHint"))}</div>
					</div>
					<button class="qq-btn primary qq-btn-open" data-i18n="launcherOpen">${esc(t("launcherOpen"))}</button>
				</div>
			</div>

			<!-- 弹窗面板本体：遮罩/叠层/Esc/滚动锁都由宿主 Modal 提供，这里只画面板 -->
			<div class="qq-panel qq-scope" role="dialog" aria-modal="true" aria-labelledby="qq-dialog-title" tabindex="-1">
					<div class="qq-head">
						<div class="qq-avatar" aria-hidden="true">${QQ_ICON}</div>
						<div class="qq-head-main">
							<h1 class="qq-title" id="qq-dialog-title" data-i18n="workbenchTitle">${esc(t("workbenchTitle"))}</h1>
							<div class="qq-sub qq-metric-username">--</div>
						</div>
						<span class="qq-status-badge"><span class="qq-status-dot"></span><span class="qq-status-text" data-i18n="checking">${esc(t("checking"))}</span></span>
						<button class="qq-iconbtn qq-btn-refresh" title="${esc(t("refreshStatus"))}" aria-label="${esc(t("refreshStatus"))}">
							<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/></svg>
						</button>
						<button class="qq-iconbtn qq-panel-close" title="${esc(t("close"))}" aria-label="${esc(t("close"))}">
							<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
						</button>
					</div>

					<div class="qq-body">
						<!-- 白名单拦下的发送者：空名单 = 拒所有人，所以必须能看见「谁想跟我说话」并一键放行 -->
						<div class="qq-blocked-card" hidden>
							<div class="qq-section-head">
								<h2 class="qq-h2" data-i18n="blockedTitle">${esc(t("blockedTitle"))}</h2>
								<span class="qq-faint" data-i18n="blockedSubtitle">${esc(t("blockedSubtitle"))}</span>
							</div>
							<div class="qq-blocked-list"></div>
						</div>

						<div class="qq-stat-row">
							<div class="qq-stat">
								<div class="qq-k" data-i18n="recvCount">${esc(t("recvCount"))}</div>
								<div class="qq-num qq-metric-recv">--</div>
							</div>
							<div class="qq-stat">
								<div class="qq-k" data-i18n="sentCount">${esc(t("sentCount"))}</div>
								<div class="qq-num qq-metric-sent">--</div>
							</div>
							<div class="qq-stat">
								<div class="qq-k" data-i18n="connState">${esc(t("connState"))}</div>
								<div class="qq-num text qq-metric-state" data-i18n="checking">${esc(t("checking"))}</div>
							</div>
						</div>

						<div class="qq-qr-card">
							<div class="qq-qr-body"></div>
						</div>

						<div>
							<div class="qq-section-head">
								<h2 class="qq-h2" data-i18n="recentTitle">${esc(t("recentTitle"))}</h2>
								<span class="qq-faint" data-i18n="recentSubtitle">${esc(t("recentSubtitle"))}</span>
							</div>
							<div class="qq-recent-list"></div>
						</div>
					</div>

					<div class="qq-foot">
						<button class="qq-btn ghost qq-btn-config" data-i18n="openConfig">${esc(t("openConfig"))}</button>
						<div style="flex: 1"></div>
						<button class="qq-btn qq-btn-toggle-bot" data-i18n="toggleBot">${esc(t("toggleBot"))}</button>
					</div>

					<!-- 设置：弹窗底部滑出的抽屉，不再另开一层浮层 -->
					<div class="qq-panel-settings" role="group" aria-label="${esc(t("openConfig"))}">
						<div class="qq-sheet-grab" aria-hidden="true"></div>
						<div class="qq-sheet-head">
							<h2 class="qq-h2" data-i18n="openConfig">${esc(t("openConfig"))}</h2>
							<div style="flex: 1"></div>
							<button class="qq-iconbtn qq-modal-close" aria-label="${esc(t("close"))}">
								<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
							</button>
						</div>

						<div class="qq-sheet-body">
							<div class="qq-field">
								<label data-i18n="appIdLabel">${esc(t("appIdLabel"))}</label>
								<div class="qq-input">
									<input type="text" class="qq-cfg-appid" data-i18n-ph="appIdPlaceholder" placeholder="${esc(t("appIdPlaceholder"))}" spellcheck="false" />
								</div>
							</div>

							<div class="qq-field">
								<label data-i18n="secretLabel">${esc(t("secretLabel"))}</label>
								<div class="qq-input">
									<input type="password" class="qq-cfg-clientsecret" data-i18n-ph="secretPlaceholder" placeholder="${esc(t("secretPlaceholder"))}" />
									<span class="qq-input-trail" data-i18n="secretStored">${esc(t("secretStored"))}</span>
								</div>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-cfg-sandbox" class="qq-cfg-sandbox" />
								<label for="qq-cfg-sandbox" data-i18n="sandboxLabel">${esc(t("sandboxLabel"))}</label>
							</div>

							<div class="qq-field">
								<label data-i18n="wsTitle">${esc(t("wsTitle"))}</label>
								<div class="qq-faint qq-ws-status" data-i18n="loading">${esc(t("loading"))}</div>
								<div class="qq-input-row">
									<div class="qq-input">
										<input type="text" class="qq-ws-input" data-i18n-ph="wsPlaceholder" placeholder="${esc(t("wsPlaceholder"))}" spellcheck="false" />
									</div>
									<div class="qq-input" style="flex: 1; min-width: 150px">
										<select class="qq-ws-select">
											<option value="" data-i18n="wsSelectPlaceholder">${esc(t("wsSelectPlaceholder"))}</option>
										</select>
									</div>
								</div>
								<div class="qq-input-row">
									<button class="qq-btn sm qq-ws-browse" data-i18n="wsBrowse">${esc(t("wsBrowse"))}</button>
									<button class="qq-btn sm qq-ws-use-cwd" data-i18n="wsUseCwd">${esc(t("wsUseCwd"))}</button>
									<button class="qq-btn sm qq-ws-clear" data-i18n="wsClear">${esc(t("wsClear"))}</button>
									<button class="qq-btn sm primary qq-ws-save" data-i18n="wsSetRoot">${esc(t("wsSetRoot"))}</button>
								</div>
							</div>

							<div class="qq-grid-2">
								<div class="qq-field">
									<label data-i18n="modelTitle">${esc(t("modelTitle"))}</label>
									<div class="qq-input">
										<input type="text" class="qq-model-input" data-i18n-ph="modelPlaceholder" placeholder="${esc(t("modelPlaceholder"))}" spellcheck="false" />
										<button class="qq-btn sm ghost qq-model-browse" data-i18n="modelBrowse">${esc(t("modelBrowse"))}</button>
									</div>
								</div>
								<div class="qq-field">
									<label data-i18n="thinkingLabel">${esc(t("thinkingLabel"))}</label>
									<div class="qq-input">
										<select class="qq-thinking-select">
											<option value="" data-i18n="thinkingDefault">${esc(t("thinkingDefault"))}</option>
											<option value="off" data-i18n="thinkingOff">${esc(t("thinkingOff"))}</option>
											<option value="low" data-i18n="thinkingLow">${esc(t("thinkingLow"))}</option>
											<option value="medium" data-i18n="thinkingMedium">${esc(t("thinkingMedium"))}</option>
											<option value="high" data-i18n="thinkingHigh">${esc(t("thinkingHigh"))}</option>
											<option value="max" data-i18n="thinkingMax">${esc(t("thinkingMax"))}</option>
										</select>
									</div>
								</div>
							</div>

							<div class="qq-input-row">
								<button class="qq-btn sm qq-model-save" data-i18n="saveConfig">${esc(t("saveConfig"))}</button>
								<button class="qq-btn sm ghost qq-model-clear" data-i18n="modelClear">${esc(t("modelClear"))}</button>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-bind-active" class="qq-bind-active-check" />
								<div class="qq-toggle-copy">
									<label for="qq-bind-active" data-i18n="bindActiveLabel">${esc(t("bindActiveLabel"))}</label>
									<div class="qq-faint" data-i18n="bindActiveHint">${esc(t("bindActiveHint"))}</div>
								</div>
							</div>

							<div class="qq-field">
								<label data-i18n="timeoutLabel">${esc(t("timeoutLabel"))}</label>
								<div class="qq-input">
									<input type="number" class="qq-cfg-timeout" min="15" max="600" placeholder="90" />
								</div>
							</div>

							<div class="qq-grid-2">
								<div class="qq-field">
									<label data-i18n="defaultChannelLabel">${esc(t("defaultChannelLabel"))}</label>
									<div class="qq-input">
										<input type="text" class="qq-cfg-default-channel" data-i18n-ph="defaultChannelPlaceholder" placeholder="${esc(t("defaultChannelPlaceholder"))}" spellcheck="false" />
									</div>
								</div>
								<div class="qq-field">
									<label data-i18n="broadcastChannelLabel">${esc(t("broadcastChannelLabel"))}</label>
									<div class="qq-input">
										<input type="text" class="qq-cfg-broadcast-channel" data-i18n-ph="broadcastChannelPlaceholder" placeholder="${esc(t("broadcastChannelPlaceholder"))}" spellcheck="false" />
									</div>
								</div>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-notify-question" class="qq-cfg-notify-question" />
								<label for="qq-notify-question" data-i18n="notifyQuestionLabel">${esc(t("notifyQuestionLabel"))}</label>
							</div>
							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-notify-runend" class="qq-cfg-notify-runend" />
								<label for="qq-notify-runend" data-i18n="notifyRunEndLabel">${esc(t("notifyRunEndLabel"))}</label>
							</div>

							<div class="qq-field">
								<label data-i18n="sendTitle">${esc(t("sendTitle"))}</label>
								<div class="qq-input-row">
									<div class="qq-input">
										<input type="text" class="qq-send-channelid" data-i18n-ph="channelPlaceholder" placeholder="${esc(t("channelPlaceholder"))}" spellcheck="false" />
									</div>
									<button class="qq-btn sm qq-btn-fetch-channels" data-i18n="fetchChannels">${esc(t("fetchChannels"))}</button>
								</div>
								<div class="qq-input" style="display: none">
									<select class="qq-channels-dropdown"></select>
								</div>
								<div class="qq-input">
									<textarea class="qq-send-text" rows="2" data-i18n-ph="messagePlaceholder" placeholder="${esc(t("messagePlaceholder"))}"></textarea>
								</div>
								<div class="qq-input">
									<input type="text" class="qq-send-media" data-i18n-ph="mediaPlaceholder" placeholder="${esc(t("mediaPlaceholder"))}" spellcheck="false" />
								</div>
								<div class="qq-input-row">
									<div class="qq-input" style="flex: 0 0 110px; min-width: 110px">
										<select class="qq-send-openid-type">
											<option value="user" data-i18n="openidTypeUser">${esc(t("openidTypeUser"))}</option>
											<option value="group" data-i18n="openidTypeGroup">${esc(t("openidTypeGroup"))}</option>
										</select>
									</div>
									<div class="qq-input">
										<input type="text" class="qq-send-openid" data-i18n-ph="openidPlaceholder" placeholder="${esc(t("openidPlaceholder"))}" spellcheck="false" />
									</div>
									<button class="qq-btn sm qq-btn-send" data-i18n="sendMessage">${esc(t("sendMessage"))}</button>
								</div>
								<div class="qq-faint" data-i18n="mediaHint">${esc(t("mediaHint"))}</div>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-require-mention" class="qq-cfg-require-mention" />
								<div class="qq-toggle-copy">
									<label for="qq-require-mention" data-i18n="requireMentionLabel">${esc(t("requireMentionLabel"))}</label>
									<div class="qq-faint" data-i18n="requireMentionHint">${esc(t("requireMentionHint"))}</div>
								</div>
							</div>

							<div class="qq-field">
								<label data-i18n="allowedUsersLabel">${esc(t("allowedUsersLabel"))}</label>
								<div class="qq-input">
									<input type="text" class="qq-cfg-allowed-users" data-i18n-ph="allowedUsersPlaceholder" placeholder="${esc(t("allowedUsersPlaceholder"))}" spellcheck="false" />
								</div>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-allow-all-senders" class="qq-cfg-allow-all" />
								<div class="qq-toggle-copy">
									<label for="qq-allow-all-senders" data-i18n="allowAllSendersLabel">${esc(t("allowAllSendersLabel"))}</label>
									<div class="qq-faint" data-i18n="allowAllSendersHint">${esc(t("allowAllSendersHint"))}</div>
								</div>
							</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-inbound-media" class="qq-cfg-inbound-media" />
								<div class="qq-toggle-copy">
									<label for="qq-inbound-media" data-i18n="inboundMediaLabel">${esc(t("inboundMediaLabel"))}</label>
								</div>
							</div>

							<div class="qq-grid-2">
								<div class="qq-field">
									<label data-i18n="replyModeLabel">${esc(t("replyModeLabel"))}</label>
									<div class="qq-input">
										<select class="qq-cfg-reply-mode">
											<option value="text" data-i18n="replyModeText">${esc(t("replyModeText"))}</option>
											<option value="voice" data-i18n="replyModeVoice">${esc(t("replyModeVoice"))}</option>
											<option value="both" data-i18n="replyModeBoth">${esc(t("replyModeBoth"))}</option>
										</select>
									</div>
								</div>
								<div class="qq-field">
									<label data-i18n="voiceEngineLabel">${esc(t("voiceEngineLabel"))}</label>
									<div class="qq-input">
										<select class="qq-cfg-voice-engine"></select>
									</div>
								</div>
								<div class="qq-field">
									<label data-i18n="voiceSpeakerLabel">${esc(t("voiceSpeakerLabel"))}</label>
									<div class="qq-input">
										<select class="qq-cfg-voice-speaker"></select>
									</div>
								</div>
								<div class="qq-field">
									<label data-i18n="voiceRateLabel">${esc(t("voiceRateLabel"))}</label>
									<div class="qq-input">
										<input type="number" class="qq-cfg-voice-rate" min="0.5" max="2" step="0.1" value="1" />
									</div>
								</div>
							</div>

							<div class="qq-voice-error" role="alert"></div>
							<div class="qq-faint" data-i18n="voiceHint">${esc(t("voiceHint"))}</div>

							<div class="qq-toggle-row">
								<input type="checkbox" id="qq-bot-enabled" class="qq-cfg-bot-enabled" />
								<label for="qq-bot-enabled" data-i18n="botEnabledLabel">${esc(t("botEnabledLabel"))}</label>
							</div>

							<div class="qq-field">
								<label data-i18n="guideTitle">${esc(t("guideTitle"))}</label>
								<div class="qq-guide">
									<div class="qq-guide-step"><span class="qq-guide-n">1</span><span>${esc(t("guideCreate"))} <a href="https://q.qq.com/" target="_blank" rel="noopener">q.qq.com</a></span></div>
									<div class="qq-guide-step"><span class="qq-guide-n">2</span><span>${esc(t("guideBind"))}</span></div>
									<div class="qq-guide-step"><span class="qq-guide-n">3</span><span>${esc(t("guideGroup"))}</span></div>
									<div class="qq-guide-step"><span class="qq-guide-n">4</span><span>${esc(t("guideMention"))}</span></div>
									<div class="qq-guide-step"><span class="qq-guide-n">5</span><span>${esc(t("guideDocs"))} <a href="https://bot.q.qq.com/wiki/agent-qqbot/" target="_blank" rel="noopener">${esc(t("guideDocsAgent"))}</a> · <a href="https://bot.q.qq.com/wiki/develop/api-v2/" target="_blank" rel="noopener">${esc(t("guideDocsApi"))}</a></span></div>
								</div>
							</div>
						</div>

						<div class="qq-sheet-foot">
							<button class="qq-btn qq-btn-test-cfg" data-i18n="testConnection">${esc(t("testConnection"))}</button>
							<div class="qq-sheet-actions">
								<button class="qq-btn ghost qq-modal-cancel" data-i18n="cancel">${esc(t("cancel"))}</button>
								<button class="qq-btn primary qq-btn-save-cfg" data-i18n="saveConfigBtn">${esc(t("saveConfigBtn"))}</button>
							</div>
						</div>
					</div>
				</div>
			</div>
		`;

		// ── 挂载面 ──
		// `modal`：宿主 Modal 提供遮罩、叠层、Esc、滚动锁与点遮罩关闭，这里只画面板本体。
		// `view` ：工作区里的那一页，只留一张「打开工作台」卡片。**mount 绝不自己开弹窗**：
		//          宿主会把每个插件的视图都预先挂在隐藏面板里（切视图不丢状态），mount 里一旦
		//          调 `openModal`，每次刷新页面都会莫名弹出工作台。开弹窗只由用户点击触发
		//          （顶栏条目的 `opens` 直连 `modal.dialog`，或这张卡片上的按钮）。
		const surface = ctx?.surface === "modal" ? "modal" : "view";
		const hostApi = () => globalThis.window?.__piWebUiHost;
		// 槽里的条目 id 带插件命名空间（`qq:qq-workspace`），这里用自己的 itemId，宿主按后缀回退匹配。
		const QQ_MODAL_ID = `${ctx?.pluginId || "qq"}:qq-workspace`;

		if (surface === "view") {
			// 工作区页只当跳板：面板 DOM 立刻摘掉（宿主弹窗才是唯一外壳），
			// 免得面板在页里留一份隐藏副本、也免得关掉弹窗后停在一张空页上。
			const launcher = el.querySelector(".qq-launcher");
			const strayPanel = el.querySelector(".qq-panel");
			if (strayPanel) strayPanel.remove();

			// 页里只留卡片：点按钮才开弹窗，开不出来（旧宿主没有弹窗入口）就当场说明原因。
			if (launcher) {
				launcher.hidden = false;
				const hint = launcher.querySelector(".qq-faint");
				launcher.querySelector(".qq-btn-open")?.addEventListener("click", () => {
					let opened = false;
					try {
						opened = hostApi()?.openModal?.(QQ_MODAL_ID) === true;
					} catch {
						opened = false;
					}
					if (!opened && hint) hint.textContent = t("launcherUnsupported");
				});
			}
			return () => {};
		}

		const panelEl = el.querySelector(".qq-panel");
		const launcherEl = el.querySelector(".qq-launcher");
		launcherEl?.remove();
		el.replaceChildren(panelEl);
		requestAnimationFrame(() => panelEl?.focus?.({ preventScroll: true }));

		/** 收起面板：弹窗由宿主关（它同时解锁滚动、清遮罩）。 */
		function closePanel() {
			try {
				hostApi()?.closeModal?.();
			} catch {}
		}

		const q = (sel) => el.querySelector(sel);
		const qrBodyEl = q(".qq-qr-body");
		const statusBadge = q(".qq-status-badge");
		const statusText = q(".qq-status-text");
		const statusDot = q(".qq-status-dot");
		const metricState = q(".qq-metric-state");
		const metricUsername = q(".qq-metric-username");
		const metricRecv = q(".qq-metric-recv");
		const metricSent = q(".qq-metric-sent");
		const sheet = q(".qq-panel-settings");

		const wsStatusEl = q(".qq-ws-status");
		const wsInputEl = q(".qq-ws-input");
		const wsSelectEl = q(".qq-ws-select");
		const wsBrowseBtn = q(".qq-ws-browse");
		const wsSaveBtn = q(".qq-ws-save");
		const wsUseCwdBtn = q(".qq-ws-use-cwd");
		const wsClearBtn = q(".qq-ws-clear");

		const modelInputEl = q(".qq-model-input");
		const modelBrowseBtn = q(".qq-model-browse");
		const thinkingSelectEl = q(".qq-thinking-select");
		const bindActiveCheckEl = q(".qq-bind-active-check");
		const modelSaveBtn = q(".qq-model-save");
		const modelClearBtn = q(".qq-model-clear");

		const cfgAppId = q(".qq-cfg-appid");
		const cfgClientSecret = q(".qq-cfg-clientsecret");
		const cfgSandbox = q(".qq-cfg-sandbox");
		const cfgDefaultChannel = q(".qq-cfg-default-channel");
		const cfgBroadcastChannel = q(".qq-cfg-broadcast-channel");
		const cfgNotifyQuestion = q(".qq-cfg-notify-question");
		const cfgInboundMedia = q(".qq-cfg-inbound-media");
		const cfgNotifyRunEnd = q(".qq-cfg-notify-runend");
		const cfgBotEnabled = q(".qq-cfg-bot-enabled");
		const cfgAllowedUsers = q(".qq-cfg-allowed-users");
		const cfgAllowAllSenders = q(".qq-cfg-allow-all");
		const cfgTimeout = q(".qq-cfg-timeout");
		const cfgRequireMention = q(".qq-cfg-require-mention");
		const cfgReplyMode = q(".qq-cfg-reply-mode");
		const cfgVoiceEngine = q(".qq-cfg-voice-engine");
		const cfgVoiceSpeaker = q(".qq-cfg-voice-speaker");
		const cfgVoiceRate = q(".qq-cfg-voice-rate");
		const voiceError = q(".qq-voice-error");

		let currentState = {};
		let currentWorkspace = "";
		let currentHostCwd = "";

		panelSendSink = (payload) => ctx.send(payload);
		if (pendingWorkspace) {
			const next = pendingWorkspace;
			pendingWorkspace = null;
			ctx.send({ type: "set_workspace", workspace: next });
		}

		function setBadge(text, color) {
			if (statusText) statusText.textContent = text;
			else if (statusBadge) statusBadge.textContent = text;
			if (statusDot) statusDot.style.background = color;
		}

		function renderBlockedSenders(b = {}) {
			const card = q(".qq-blocked-card");
			const listEl = q(".qq-blocked-list");
			if (!card || !listEl) return;
			const list = Array.isArray(b.blockedSenders) ? b.blockedSenders : [];
			card.hidden = list.length === 0;
			if (list.length === 0) {
				listEl.replaceChildren();
				return;
			}
			listEl.replaceChildren(
				...list.map((item) => {
					const row = document.createElement("div");
					row.style.cssText = "display: flex; align-items: center; gap: 10px; padding: 6px 0; min-width: 0;";
					const idEl = document.createElement("code");
					idEl.textContent = item.id;
					idEl.style.cssText = "flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
					const btn = document.createElement("button");
					btn.className = "qq-btn sm ghost";
					btn.style.flexShrink = "0";
					btn.textContent = t("allowSender");
					btn.addEventListener("click", async () => {
						btn.disabled = true;
						try {
							const res = await sendHost("allow_sender", { authorId: item.id });
							if (!res?.success) throw new Error(res?.message || t("unknownError"));
							if (Array.isArray(res.allowedUsers))
								currentState.config = { ...(currentState.config || {}), allowedUsers: res.allowedUsers };
						} catch (error) {
							alert?.(String(error?.message || error));
						} finally {
							btn.disabled = false;
						}
					});
					row.append(idEl, btn);
					return row;
				}),
			);
		}

		function updateStatusView(b = {}) {
			renderBlockedSenders(b);
			if (b.state === "connected") {
				setBadge(t("statusOnline"), "var(--green, #22c55e)");
				metricState.textContent = b.lastError
					? t("metricDeliveryFailed", { error: b.lastError })
					: t("metricConnected");
				metricState.style.color = b.lastError ? "var(--red, #ef4444)" : "var(--green, #22c55e)";
			} else if (b.state === "connecting") {
				setBadge(t("statusConnecting"), "var(--amber, #eab308)");
				metricState.textContent = t("metricConnecting");
				metricState.style.color = "var(--amber, #eab308)";
			} else if (b.state === "error") {
				setBadge(t("statusError"), "var(--red, #ef4444)");
				metricState.textContent = b.lastError ? t("metricErrored", { error: b.lastError }) : t("metricConnError");
				metricState.style.color = "var(--red, #ef4444)";
			} else {
				setBadge(t("notRunning"), "var(--text-dim)");
				metricState.textContent = t("notRunning");
				metricState.style.color = "var(--text-dim)";
			}

			metricUsername.textContent = b.botUsername ? `${b.botUsername}` : "--";
			metricRecv.textContent = t("countMessages", { count: b.messagesReceived || 0 });
			metricSent.textContent = t("countMessages", { count: b.messagesReplied || 0 });
		}

		function renderWorkspace(s = {}) {
			const cfg = s.config || {};
			const ws = String(cfg.workspace ?? "").trim();
			const hostCwd = String(s.hostCwd ?? "").trim();
			currentWorkspace = ws;
			currentHostCwd = hostCwd;

			if (document.activeElement !== wsInputEl) {
				wsInputEl.value = ws;
			}

			if (ws) {
				wsStatusEl.innerHTML = t("wsFixed", { path: codeTag(ws) });
			} else if (hostCwd) {
				wsStatusEl.innerHTML = t("wsFollowing", { path: codeTag(hostCwd) });
			} else {
				wsStatusEl.textContent = t("wsFollowHost");
			}

			if (wsSelectEl) {
				const options = [{ label: t("wsSelectOption"), value: "" }];
				if (hostCwd) {
					const name =
						hostCwd
							.replace(/[\\/]+$/, "")
							.split(/[\\/]/)
							.pop() || hostCwd;
					options.push({ label: t("wsCurrentOption", { name, path: hostCwd }), value: hostCwd });
				}
				if (ws && ws !== hostCwd) {
					const name =
						ws
							.replace(/[\\/]+$/, "")
							.split(/[\\/]/)
							.pop() || ws;
					options.push({ label: t("wsPinnedOption", { name, path: ws }), value: ws });
				}
				try {
					const hostProjects = globalThis.window?.__piWebUiHost?.listProjects?.() ?? [];
					for (const p of hostProjects) {
						if (p && !options.some((o) => o.value === p)) {
							const name =
								p
									.replace(/[\\/]+$/, "")
									.split(/[\\/]/)
									.pop() || p;
							options.push({ label: `${name} (${p})`, value: p });
						}
					}
				} catch {}

				wsSelectEl.innerHTML = "";
				for (const opt of options) {
					const o = document.createElement("option");
					o.value = opt.value;
					o.textContent = opt.label;
					wsSelectEl.appendChild(o);
				}
			}
		}

		let qrState = { status: "idle", url: "", appId: "", error: null };

		/** 扫码连接卡渲染：状态只来自服务端（同一个状态机），这里不做本地猜测。 */
		function renderQrConnect(state = {}) {
			qrState = { ...qrState, ...state };
			if (!qrBodyEl) return;
			const status = qrState.status || "idle";
			const configured = Boolean(currentState?.config?.appId && currentState?.config?.hasClientSecret);

			const line = (() => {
				if (status === "failed")
					return `<div class="qq-faint" style="color: var(--red, #ef4444)">${esc(
						t("qrFailed", { error: qrState.error || t("unknownError") }),
					)}</div>`;
				if (status === "success")
					return `<div class="qq-faint" style="color: var(--green, #22c55e)">${esc(
						t("qrSuccess", { appId: qrState.appId || "" }),
					)}</div>`;
				if (status === "expired") return `<div class="qq-faint">${esc(t("qrExpired"))}</div>`;
				if (status === "starting") return `<div class="qq-faint">${esc(t("qrStarting"))}</div>`;
				if (status === "waiting") return `<div class="qq-muted">${esc(t("qrWaiting"))}</div>`;
				return "";
			})();

			const cancelBtn = `<button class="qq-btn ghost sm qq-qr-cancel">${esc(t("qrCancel"))}</button>`;

			if ((status === "waiting" || status === "expired") && qrState.url) {
				qrBodyEl.innerHTML = `
					<div class="qq-qr-row">
						<div class="qq-qr-frame" data-qr="1"></div>
						<div class="qq-qr-copy">
							<div class="qq-eyebrow">${esc(t("qrTitle"))}</div>
							${line}
							<div class="qq-qr-link"><a href="${esc(qrState.url)}" target="_blank" rel="noopener">${esc(t("qrOpenLink"))}</a></div>
							<div class="qq-qr-actions">${cancelBtn}</div>
						</div>
					</div>`;
				paintQr(qrBodyEl.querySelector('[data-qr="1"]'), qrState.url);
			} else if (status === "starting" || status === "expired") {
				qrBodyEl.innerHTML = `<div class="qq-qr-copy">${line}<div class="qq-qr-actions">${cancelBtn}</div></div>`;
			} else if (status === "success") {
				qrBodyEl.innerHTML = `<div class="qq-qr-copy"><div class="qq-eyebrow">${esc(t("qrTitle"))}</div>${line}</div>`;
			} else if (configured) {
				qrBodyEl.innerHTML = `
					<div class="qq-qr-copy">
						<div class="qq-eyebrow">${esc(t("qrTitle"))}</div>
						<div class="qq-muted">${esc(t("qrConfigured"))}</div>
					</div>`;
			} else {
				qrBodyEl.innerHTML = `
					<div class="qq-qr-copy">
						<div class="qq-eyebrow">${esc(t("qrTitle"))}</div>
						${line}
						<div class="qq-muted">${esc(t("qrDesc"))}</div>
						<div class="qq-qr-actions">
							<button class="qq-btn primary sm qq-qr-start">${esc(t("qrStart"))}</button>
						</div>
					</div>`;
			}

			qrBodyEl.querySelector(".qq-qr-cancel")?.addEventListener("click", () => void cancelQrConnect());
			qrBodyEl.querySelector(".qq-qr-start")?.addEventListener("click", () => void startQrConnect());
		}

		/** 本地把绑定 URL 画成二维码：官方 SDK 只给 URL，图片由前端生成，不经第二台服务器。 */
		function paintQr(slot, url) {
			if (!slot) return;
			void loadQrFactory().then((factory) => {
				if (!slot.isConnected) return;
				try {
					if (!factory) throw new Error("no qr encoder");
					const qr = factory(0, "M");
					qr.addData(url);
					qr.make();
					slot.innerHTML = qr.createSvgTag(4, 0);
				} catch {
					slot.innerHTML = `<pre class="qq-faint qq-wrap" style="margin:0">${esc(url)}</pre>`;
				}
			});
		}

		async function startQrConnect() {
			renderQrConnect({ status: "starting", url: "", error: null });
			const res = await sendHost("qr_connect_start");
			if (res?.type !== "qr_connect_state") {
				renderQrConnect({ status: "failed", error: res?.message || t("hostNotReady") });
				return;
			}
			if (res.success === false) {
				renderQrConnect({ status: "failed", error: res.message || "" });
				return;
			}
			renderQrConnect(res);
		}

		async function cancelQrConnect() {
			await sendHost("qr_connect_cancel");
			renderQrConnect({ status: "idle", url: "", appId: "", error: null });
		}

		function renderModelAndThinking(s = {}) {
			const cfg = s.config || {};
			if (document.activeElement !== modelInputEl) {
				modelInputEl.value = cfg.model || "";
			}
			thinkingSelectEl.value = cfg.thinkingLevel || "";
			bindActiveCheckEl.checked = Boolean(cfg.bindActive);
		}

		function renderRecentChats(chats = []) {
			const listEl = q(".qq-recent-list");
			if (!listEl) return;
			if (!Array.isArray(chats) || chats.length === 0) {
				listEl.innerHTML = `<div class="qq-faint" style="padding: 14px 4px" data-i18n="recentEmpty">${esc(t("recentEmpty"))}</div>`;
				return;
			}

			listEl.innerHTML = "";
			for (const item of chats) {
				const row = document.createElement("div");
				row.style.cssText = "justify-content: space-between; gap: 12px; flex-wrap: wrap;";

				const infoCol = document.createElement("div");
				infoCol.style.cssText = "flex: 1; min-width: 200px;";

				const metaRow = document.createElement("div");
				metaRow.style.cssText =
					"display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--text-faint); margin-bottom: 4px; min-width: 0;";
				const timeStr = item.updatedAt ? new Date(item.updatedAt).toLocaleTimeString() : "";
				metaRow.innerHTML = `<strong>${esc(item.authorId)}</strong>${timeStr ? `<span>• ${timeStr}</span>` : ""}<span>• ${esc(t("chatSession"))}<code>${item.conversationId}</code></span>`;

				const textDiv = document.createElement("div");
				textDiv.style.cssText =
					"font-size: 12.5px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
				const promptPreview = item.lastUserText
					? `<strong data-i18n="askPrefix">${esc(t("askPrefix"))}</strong>${item.lastUserText}`
					: "";
				const replyPreview = item.lastAssistantText
					? ` <span style="color:var(--text-dim);"><strong data-i18n="replyPrefix">${esc(t("replyPrefix"))}</strong>${item.lastAssistantText}</span>`
					: "";
				textDiv.innerHTML = promptPreview + replyPreview || esc(t("noMessageText"));

				infoCol.appendChild(metaRow);
				infoCol.appendChild(textDiv);

				const btn = document.createElement("button");
				btn.className = "qq-btn sm ghost";
				btn.style.flexShrink = "0";
				btn.textContent = t("openChat");
				btn.title = t("openChatTitle");

				btn.addEventListener("click", async () => {
					const bridge = globalThis.window?.__piWebUiHost;
					btn.disabled = true;
					btn.textContent = t("opening");
					try {
						if (bridge?.sessions?.open) {
							// 会话文件（`sessionId`）是重启也不变的身份；`conversationId` 只是本进程句柄，重启后已经失效。
							await bridge.sessions.open(item.sessionId || item.openId || item.conversationId);
						}
						bridge?.setView?.("chat");
					} finally {
						btn.disabled = false;
						btn.textContent = t("openChat");
					}
				});

				row.appendChild(infoCol);
				row.appendChild(btn);
				listEl.appendChild(row);
			}
		}

		if (typeof ctx.onData === "function") {
			offData = ctx.onData((payload) => {
				const rid = payload && payload.__rid;
				if (rid && pendingReplies.has(rid)) {
					const waiter = pendingReplies.get(rid);
					pendingReplies.delete(rid);
					clearTimeout(waiter.timer);
					waiter.resolve(payload);
					return;
				}
				if (payload?.type === "bot_status" && payload.status) {
					updateStatusView(payload.status);
				}
				if (payload?.type === "recent_chats" && Array.isArray(payload.recentChats)) {
					renderRecentChats(payload.recentChats);
				}
				if (payload?.type === "qr_connect_state") {
					renderQrConnect(payload);
					// 绑定成功后 AppID / 连接状态都变了：重拉一次，别让面板继续显示旧凭据。
					if (payload.status === "success") void refresh();
				}
			});
		}

		function sendHost(type, payload = {}) {
			if (typeof ctx.send === "function") {
				const rid = `qq-${++ridSeq}-${Date.now()}`;
				return new Promise((resolve) => {
					const timer = setTimeout(() => {
						pendingReplies.delete(rid);
						resolve({ success: false, message: t("hostTimeout") });
					}, 30000);
					pendingReplies.set(rid, { resolve, timer });
					try {
						ctx.send({ ...payload, type, __rid: rid });
					} catch (err) {
						pendingReplies.delete(rid);
						clearTimeout(timer);
						resolve({ success: false, message: String(err?.message || err) });
					}
				});
			}
			return Promise.resolve({ success: false, message: t("hostNotReady") });
		}

		async function refresh() {
			const res = await sendHost("get_state");
			if (!res || res.type !== "state") return;
			currentState = {
				...res,
				config: {
					...(currentState.config || {}),
					...(res.config || {}),
				},
			};
			updateStatusView(res.botStatus || {});
			renderWorkspace(res);
			renderModelAndThinking(res);
			renderRecentChats(res.recentChats || []);
			renderQrConnect(res.qrConnect || { status: "idle" });
		}

		q(".qq-btn-refresh").addEventListener("click", () => refresh());

		// ── 弹窗壳：打开 / 关闭 / 遮罩 / Esc ──
		q(".qq-panel-close")?.addEventListener("click", () => closePanel());

		wsSelectEl?.addEventListener("change", () => {
			const val = wsSelectEl.value;
			if (val) {
				wsInputEl.value = val;
			}
		});

		wsBrowseBtn?.addEventListener("click", async () => {
			const host = globalThis.window?.__piWebUiHost;
			if (typeof host?.pickDirectory !== "function") return;
			const res = await host.pickDirectory({
				title: t("pickDirTitle"),
				initialPath: wsInputEl.value.trim() || currentWorkspace || currentHostCwd,
			});
			if (res?.ok && res.path) {
				wsInputEl.value = res.path;
				const r = await sendHost("set_workspace", { workspace: res.path });
				if (r?.success) await refresh();
			}
		});

		wsSaveBtn?.addEventListener("click", async () => {
			const val = wsInputEl.value.trim();
			const r = await sendHost("set_workspace", { workspace: val });
			if (r?.success) {
				alert?.(t("workspaceSet", { path: val || t("followGlobal") }));
				await refresh();
			} else {
				alert?.(t("switchFailed", { error: r?.message || t("unknownError") }));
			}
		});

		wsUseCwdBtn?.addEventListener("click", async () => {
			if (currentHostCwd) {
				wsInputEl.value = currentHostCwd;
				const r = await sendHost("set_workspace", { workspace: currentHostCwd });
				if (r?.success) await refresh();
			}
		});

		wsClearBtn?.addEventListener("click", async () => {
			wsInputEl.value = "";
			const r = await sendHost("set_workspace", { workspace: "" });
			if (r?.success) {
				alert?.(t("workspaceCleared"));
				await refresh();
			}
		});

		modelBrowseBtn?.addEventListener("click", async () => {
			const host = globalThis.window?.__piWebUiHost;
			if (typeof host?.pickModel !== "function") return;
			const res = await host.pickModel({
				currentModelId: modelInputEl?.value?.trim() || undefined,
			});
			if (res?.ok && res.modelId) {
				modelInputEl.value = res.modelId;
			}
		});

		modelSaveBtn?.addEventListener("click", async () => {
			const m = modelInputEl.value.trim();
			const th = thinkingSelectEl.value.trim();
			const bindActive = Boolean(bindActiveCheckEl.checked);
			const cfg = {
				...(currentState.config || {}),
				model: m,
				thinkingLevel: th,
				bindActive,
			};
			const r = await sendHost("save_config", { config: cfg });
			if (r?.success) {
				alert?.(t("modelSaved"));
				await refresh();
			} else {
				alert?.(t("saveFailed", { error: r?.message || t("unknownError") }));
			}
		});

		modelClearBtn?.addEventListener("click", async () => {
			modelInputEl.value = "";
			thinkingSelectEl.value = "";
			const cfg = {
				...(currentState.config || {}),
				model: "",
				thinkingLevel: "",
			};
			const r = await sendHost("save_config", { config: cfg });
			if (r?.success) {
				alert?.(t("modelReset"));
				await refresh();
			}
		});

		bindActiveCheckEl?.addEventListener("change", async () => {
			const cfg = {
				...(currentState.config || {}),
				bindActive: Boolean(bindActiveCheckEl.checked),
			};
			await sendHost("save_config", { config: cfg });
		});

		let voiceRequest = 0;
		async function loadVoices(selected = "") {
			const request = ++voiceRequest;
			const engine = cfgVoiceEngine.value;
			cfgVoiceSpeaker.replaceChildren(new Option(t("defaultVoice"), ""));
			if (selected) cfgVoiceSpeaker.add(new Option(selected, selected));
			cfgVoiceSpeaker.value = selected;
			voiceError.textContent = currentState.botStatus?.lastVoiceError
				? t("voiceFallbackNotice", { error: currentState.botStatus.lastVoiceError })
				: "";
			try {
				const result = await sendHost("get_voice_options", { engine });
				if (request !== voiceRequest || engine !== cfgVoiceEngine.value) return;
				if (result?.type !== "voice_options") throw new Error(result?.message || t("voiceLoadFailed"));
				cfgVoiceSpeaker.replaceChildren(new Option(t("defaultVoice"), ""));
				for (const voice of result.voices || []) cfgVoiceSpeaker.add(new Option(voice.label, voice.id));
				if (selected && !(result.voices || []).some((voice) => voice.id === selected))
					cfgVoiceSpeaker.add(new Option(selected, selected));
				cfgVoiceSpeaker.value = selected;
			} catch (error) {
				if (request === voiceRequest) voiceError.textContent = error.message;
			}
		}
		function updateVoiceRate() {
			cfgVoiceRate.disabled =
				currentState.ttsEngines?.find((engine) => engine.id === cfgVoiceEngine.value)?.supportsRate === false;
			if (cfgVoiceRate.disabled) cfgVoiceRate.value = "1";
		}
		cfgVoiceEngine.addEventListener("change", () => {
			updateVoiceRate();
			void loadVoices();
		});
		q(".qq-btn-config").addEventListener("click", () => {
			const cfg = currentState.config || {};
			cfgAppId.value = cfg.appId || "";
			cfgClientSecret.value = "";
			cfgClientSecret.placeholder = cfg.hasClientSecret ? t("secretSavedPlaceholder") : t("secretPlaceholder");
			cfgSandbox.checked = Boolean(cfg.useSandbox);
			cfgDefaultChannel.value = cfg.defaultChannelId || "";
			cfgBroadcastChannel.value = cfg.broadcastChannelId || "";
			cfgNotifyQuestion.checked = cfg.notifyOnQuestion !== false;
			if (cfgInboundMedia) cfgInboundMedia.checked = cfg.inboundMedia !== false;
			if (cfgRequireMention) cfgRequireMention.checked = cfg.requireMention !== false;
			cfgNotifyRunEnd.checked = Boolean(cfg.notifyOnRunEnd);
			cfgBotEnabled.checked = Boolean(cfg.botEnabled);
			cfgAllowedUsers.value = Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers.join(", ") : "";
			if (cfgAllowAllSenders) cfgAllowAllSenders.checked = cfg.allowAllSenders === true;
			cfgTimeout.value = cfg.replyTimeoutSec || 90;
			cfgReplyMode.value = cfg.replyMode || "text";
			cfgVoiceRate.value = cfg.voiceRate || 1;
			const engines = currentState.ttsEngines?.length
				? currentState.ttsEngines
				: [{ id: "builtin", label: t("builtinVoice") }];
			cfgVoiceEngine.replaceChildren(...engines.map((engine) => new Option(engine.label, engine.id)));
			if (cfg.voiceEngine && !engines.some((engine) => engine.id === cfg.voiceEngine))
				cfgVoiceEngine.add(new Option(t("voiceNotLoaded", { engine: cfg.voiceEngine }), cfg.voiceEngine));
			cfgVoiceEngine.value = cfg.voiceEngine || "builtin";
			updateVoiceRate();
			void loadVoices(cfg.voiceSpeaker || "");

			sheet.style.display = "flex";
		});

		q(".qq-modal-close").addEventListener("click", () => (sheet.style.display = "none"));
		q(".qq-modal-cancel").addEventListener("click", () => (sheet.style.display = "none"));

		q(".qq-btn-test-cfg").addEventListener("click", async () => {
			const appId = cfgAppId.value.trim();
			const clientSecret = cfgClientSecret.value.trim();
			const hasSavedSecret = Boolean(currentState.config?.hasClientSecret);

			if (!appId) {
				alert?.(t("needAppId"));
				return;
			}
			if (!clientSecret && !hasSavedSecret) {
				alert?.(t("needSecret"));
				return;
			}

			const btn = q(".qq-btn-test-cfg");
			btn.disabled = true;
			btn.textContent = t("testing");
			try {
				const testCfg = {
					appId,
					clientSecret,
					useSandbox: Boolean(cfgSandbox.checked),
				};
				const res = await sendHost("test_config", { config: testCfg });
				if (res?.success) {
					alert?.(res.message || t("testPassed"));
				} else {
					alert?.(res?.message ? t("testFailed", { error: res.message }) : t("testNoResponse"));
				}
			} finally {
				btn.disabled = false;
				btn.textContent = t("testConnection");
			}
		});

		q(".qq-btn-save-cfg").addEventListener("click", async () => {
			const appId = cfgAppId.value.trim();
			const clientSecret = cfgClientSecret.value.trim();
			const hasSavedSecret = Boolean(currentState.config?.hasClientSecret);

			if (cfgBotEnabled.checked && (!appId || (!clientSecret && !hasSavedSecret))) {
				alert?.(t("enableNeedsCreds"));
				return;
			}

			const btn = q(".qq-btn-save-cfg");
			btn.disabled = true;
			btn.textContent = t("savingConfig");

			try {
				const newCfg = {
					...(currentState.config || {}),
					appId,
					clientSecret,
					useSandbox: Boolean(cfgSandbox.checked),
					defaultChannelId: cfgDefaultChannel.value.trim(),
					broadcastChannelId: cfgBroadcastChannel.value.trim(),
					notifyOnQuestion: Boolean(cfgNotifyQuestion.checked),
					notifyOnRunEnd: Boolean(cfgNotifyRunEnd.checked),
					inboundMedia: cfgInboundMedia
						? Boolean(cfgInboundMedia.checked)
						: currentState.config?.inboundMedia !== false,
					requireMention: cfgRequireMention
						? Boolean(cfgRequireMention.checked)
						: currentState.config?.requireMention !== false,
					replyMode: cfgReplyMode.value,
					voiceEngine: cfgVoiceEngine.value,
					voiceSpeaker: cfgVoiceSpeaker.value,
					voiceRate: Math.max(0.5, Math.min(2, Number(cfgVoiceRate.value) || 1)),
					botEnabled: Boolean(cfgBotEnabled.checked),
					allowedUsers: cfgAllowedUsers.value
						.split(/[,，\s]+/)
						.map((s) => s.trim())
						.filter(Boolean),
					allowAllSenders: cfgAllowAllSenders ? Boolean(cfgAllowAllSenders.checked) : false,
					replyTimeoutSec: Number(cfgTimeout.value) || 90,
				};

				const res = await sendHost("save_config", { config: newCfg });
				if (res?.success) {
					currentState.config = {
						...(currentState.config || {}),
						...newCfg,
					};
					sheet.style.display = "none";
					await refresh();
				} else {
					alert?.(t("saveFailed", { error: res?.message || t("unknownError") }));
				}
			} finally {
				btn.disabled = false;
				btn.textContent = t("saveConfigBtn");
			}
		});

		q(".qq-btn-toggle-bot").addEventListener("click", async () => {
			const isRunning = currentState.botStatus?.state === "connected";
			const action = isRunning ? "stop_bot" : "start_bot";
			await sendHost(action);
			await refresh();
		});

		const fetchChannelsBtn = q(".qq-btn-fetch-channels");
		const channelsDropdown = q(".qq-channels-dropdown");
		const channelInput = q(".qq-send-channelid");

		fetchChannelsBtn?.addEventListener("click", async () => {
			fetchChannelsBtn.disabled = true;
			fetchChannelsBtn.textContent = t("fetching");
			try {
				const res = await sendHost("list_channels");
				if (!res?.success) {
					alert?.(res?.message ? t("fetchFailed", { error: res.message }) : t("fetchFailedHint"));
					return;
				}
				const guilds = Array.isArray(res.guilds) ? res.guilds : [];
				if (guilds.length === 0) {
					alert?.(t("fetchNoGuilds"));
					return;
				}
				channelsDropdown.innerHTML = `<option value="" data-i18n="channelPickHint">${esc(t("channelPickHint"))}</option>`;
				let count = 0;
				for (const g of guilds) {
					for (const c of g.channels || []) {
						count++;
						const opt = document.createElement("option");
						opt.value = c.id;
						opt.textContent = t("channelOption", { guild: g.guildName, channel: c.name, id: c.id });
						channelsDropdown.appendChild(opt);
					}
				}
				if (count > 0) {
					channelsDropdown.style.display = "block";
					channelsDropdown.addEventListener("change", () => {
						if (channelsDropdown.value) {
							channelInput.value = channelsDropdown.value;
						}
					});
					alert?.(t("fetchOk", { count }));
				} else {
					alert?.(t("fetchNoSubs"));
				}
			} finally {
				fetchChannelsBtn.disabled = false;
				fetchChannelsBtn.textContent = t("fetchChannels");
			}
		});

		q(".qq-btn-send").addEventListener("click", async () => {
			const channelInput = q(".qq-send-channelid");
			const textInput = q(".qq-send-text");
			const mediaInput = q(".qq-send-media");
			const openidInput = q(".qq-send-openid");
			const openidTypeSel = q(".qq-send-openid-type");
			const text = textInput.value.trim();
			const media = mediaInput?.value?.trim?.() || "";
			const openid = openidInput?.value?.trim?.() || "";
			if (!text && !media) {
				alert?.(t("emptyMessage"));
				return;
			}

			const btn = q(".qq-btn-send");
			btn.disabled = true;
			btn.textContent = media ? t("uploading") : t("sending");
			try {
				const res = await sendHost("send_message", {
					channelId: channelInput.value.trim(),
					text,
					media,
					openid,
					openidType: openidTypeSel?.value === "group" ? "group" : "user",
				});
				if (res?.success) {
					alert?.(media ? t("sendOkMedia") : t("sendOkText"));
					textInput.value = "";
					if (mediaInput) mediaInput.value = "";
				} else {
					alert?.(t("sendFailed", { error: res?.message || t("unknownError") }));
				}
			} finally {
				btn.disabled = false;
				btn.textContent = t("sendMessage");
			}
		});

		// 宿主切语言后重渲染：静态文案就地更新 + 动态区重拉（输入值与监听保留）
		offLocale = i18n.onChange(() => {
			try {
				applyStaticTexts(el);
			} catch {}
			try {
				refresh();
			} catch {}
		});

		await refresh();

		return () => {
			panelSendSink = null;
			try {
				offLocale?.();
			} catch {}
			if (typeof offData === "function") offData();
			for (const [, waiter] of pendingReplies) {
				clearTimeout(waiter.timer);
			}
			pendingReplies.clear();
		};
	},
};
