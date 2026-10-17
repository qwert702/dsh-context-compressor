window.__ModuleLoader__.load({
	id: "dsh-context-compressor",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");

		//#region dsh-context-compressor/styles.js
		// One style tag, hashed tag id, injected once per page — the same
		// mechanism the harness bundles use for CSS modules. All classes are
		// ours (dsh-cc- prefix); nothing depends on the harness's hashed class
		// names.
		const cssId = "@dsh-context-compressor/HeaderAction.module.css";
		const css = "" +
			// action button in the conversation header title row
			".dsh-cc-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);border-radius:8px;padding:2px 10px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}" +
			".dsh-cc-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}" +
			".dsh-cc-btn[disabled]{opacity:.5;cursor:default}" +
			".dsh-cc-btn-ok{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}" +
			// inline confirm row (replace the button while confirming)
			".dsh-cc-confirm{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary)}" +
			".dsh-cc-act{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);border-radius:8px;padding:2px 8px;font-size:12px;line-height:20px;cursor:pointer}" +
			".dsh-cc-act:hover{background:var(--dsw-alias-interactive-bg-hover)}" +
			".dsh-cc-act-yes{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}" +
			".dsh-cc-error{color:var(--dsw-alias-label-danger,var(--dsw-alias-label-secondary));font-size:12px;line-height:20px}";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(cssId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-context-compressor";
			tag.dataset.pluginCss = cssId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		//#endregion

		//#region dsh-context-compressor/compress.js
		/**
		 * Call the host compress route. The host reads the source session's own
		 * event log, summarizes it into a few sentences, opens a fresh session in
		 * the same workspace with the summary injected as the first message, and
		 * returns the new session id. The API key never leaves the server.
		 * @param sessionId - the source session to compress.
		 * @returns the host result { ok, newSessionId, summary }.
		 */
		async function compressRequest(sessionId) {
			const response = await fetch("/api/dsh-context-compressor/compress", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionId }),
			});
			let data;
			try {
				data = await response.json();
			} catch {
				throw new Error("compress: invalid response");
			}
			if (data?.ok !== true || typeof data.newSessionId !== "string") {
				throw new Error(data?.error?.message ?? data?.error?.code ?? "compress: failed");
			}
			return data;
		}
		//#endregion

		//#region dsh-context-compressor/session.js
		/**
		 * Read the sessions catalog snapshot without subscribing. The client
		 * store's `ObservableSnapshot` exposes its cached reference through
		 * `getSnapshot()`; 0.2.0 removed `webReact.bindSnapshotSelector`, and the
		 * action only needs the source title at click time, so a plain read is
		 * both cheaper and enough.
		 * @param sessions - the client sessions runtime (ctx.get('sessions')).
		 * @returns the current SessionListState, or undefined when unavailable.
		 */
		function readSessionList(sessions) {
			try {
				return typeof sessions?.list?.getSnapshot === "function" ? sessions.list.getSnapshot() : void 0;
			} catch (error) {
				console.warn("[dsh-context-compressor] 读取会话列表失败：", error instanceof Error ? error.message : error);
				return void 0;
			}
		}

		/**
		 * The source session's durable title, used to carry "· 续" onto the fresh
		 * session. Only a real log-backed title qualifies: `displayTitle` falls
		 * back to the project basename and then the session id, neither of which
		 * belongs in a new session's title.
		 * @param sessions - the client sessions runtime.
		 * @param sessionId - the source session.
		 * @returns the title text, or "" when the source has none yet.
		 */
		function currentTitle(sessions, sessionId) {
			const state = readSessionList(sessions);
			const row = state === void 0 || state === null ? void 0 : state.byId?.[sessionId];
			const title = row?.title;
			return typeof title === "string" ? title : "";
		}

		/**
		 * Rename one session through its bound face. `sessions.binding()` only
		 * answers for generations someone still retains, and a session the host
		 * just created has no consumer yet, so fall back to taking a short-lived
		 * reference under this plugin's own source label: await the shared initial
		 * open, rename, release.
		 * @param sessions - the client sessions runtime.
		 * @param sessionId - the session to rename.
		 * @param title - the exact title text to set.
		 * @returns the rename result (RemoteResult with ok/title/seq).
		 */
		async function renameSession(sessions, sessionId, title) {
			const bound = typeof sessions?.binding === "function" ? sessions.binding(sessionId)?.session : void 0;
			if (bound !== void 0) return bound.rename(title);
			const reference = sessions.retain(sessionId, { source: "contextCompressor" });
			try {
				await reference.ready;
				return await reference.binding.session.rename(title);
			} finally {
				reference.release();
			}
		}

		/**
		 * Finish a successful compression: refresh the catalog, navigate to the
		 * fresh session, and carry the source title forward as "标题 · 续".
		 * 0.2.0 has no `sessions.open()` — navigation belongs to the Workspace UI
		 * owner (`uiWorkspace.openSession`). The rename is best-effort: failing to
		 * retitle a session must never turn a successful compression into an
		 * error.
		 * @param params.sessions - the client sessions runtime.
		 * @param params.openSession - navigation callback (uiWorkspace.openSession).
		 * @param params.sourceSessionId - the compressed session.
		 * @param params.newSessionId - the fresh session the host created.
		 * @returns completion once the fresh session is open.
		 */
		async function continueInFreshSession(params) {
			const { sessions, openSession, sourceSessionId, newSessionId } = params;
			await sessions.refresh();
			if (typeof openSession === "function") openSession(newSessionId);
			const title = currentTitle(sessions, sourceSessionId).trim();
			if (title === "") return;
			try {
				const result = await renameSession(sessions, newSessionId, title + " · 续");
				if (result?.ok === false) throw new Error(String(result.error?.message ?? result.error?.code ?? "rename rejected"));
			} catch (error) {
				console.warn("[dsh-context-compressor] 新会话标题续接失败（不影响压缩结果）：", error instanceof Error ? error.message : error);
			}
		}

		/**
		 * Derive what the header action may do for one Session snapshot. 0.2.0's
		 * SessionSnapshot carries `blank` / `removed` / `running` / `openState` /
		 * `pendingSubmissions` (the old `queue` and `pending` arrays are gone): a
		 * blank or removed session has nothing to compress, a running session, one
		 * with an unadmitted local submission, or one whose history window is not
		 * open yet is busy.
		 * @param snapshot - the Session snapshot (standard prop `useSession`).
		 * @returns { visible, busy }: whether to render the action, and whether to disable it.
		 */
		function evaluateSnapshot(snapshot) {
			if (snapshot === void 0 || snapshot === null) return { visible: false, busy: true };
			const visible = snapshot.blank !== true && snapshot.removed !== true;
			const queued = Array.isArray(snapshot.pendingSubmissions) && snapshot.pendingSubmissions.length > 0;
			const settled = snapshot.openState === void 0 || snapshot.openState === "open";
			return { visible, busy: snapshot.running === true || queued || !settled };
		}
		//#endregion

		//#region dsh-context-compressor/HeaderAction.js
		/**
		 * The conversation-header "压缩上下文" action. Idle it is a single
		 * button; clicking swaps it for an inline confirm ("新建会话并注入摘要，
		 * 继续当前对话？"). Confirming calls the host, then refreshes the session
		 * list and opens the fresh session — the old one stays in the sidebar as
		 * full history. Failures render an inline error with a retry.
		 * @param props.useSession - session-scope snapshot selector (standard prop).
		 * @param props.sessionId - the staged Session id (standard prop).
		 * @param props.sessions - the client sessions runtime (captured in apply).
		 * @param props.openSession - navigation callback for the fresh session (captured in apply).
		 */
		const CompressHeaderAction = react.memo(function CompressHeaderAction({ useSession, sessionId, sessions, openSession }) {
			const snapshot = useSession((s) => s);
			const currentId = snapshot?.sessionId ?? sessionId;
			const verdict = evaluateSnapshot(snapshot);
			const [phase, setPhase] = react.useState("idle");
			const [error, setError] = react.useState("");

			// Reset to idle when the session identity changes (navigation).
			react.useEffect(() => {
				setPhase("idle");
				setError("");
			}, [currentId]);

			if (verdict.visible !== true) return null;

			const busy = verdict.busy;
			const run = async () => {
				setPhase("working");
				setError("");
				try {
					const data = await compressRequest(currentId);
					// Title carry-forward is read non-reactively here, at click
					// time: see continueInFreshSession.
					await continueInFreshSession({
						sessions,
						openSession,
						sourceSessionId: currentId,
						newSessionId: data.newSessionId,
					});
				} catch (caught) {
					setError(String(caught instanceof Error ? caught.message : caught));
					setPhase("error");
					return;
				}
				setPhase("done");
			};

			if (phase === "confirm") {
				return react_jsx_runtime.jsx("span", {
					className: "dsh-cc-confirm",
					"data-context-compressor": true,
					children: [
						react_jsx_runtime.jsx("span", { children: "压缩后新建会话继续？" }, "prompt"),
						react_jsx_runtime.jsx("button", {
							type: "button",
							className: "dsh-cc-act dsh-cc-act-yes",
							disabled: busy,
							onClick: () => {
								run();
							},
							children: "确认",
						}, "yes"),
						react_jsx_runtime.jsx("button", {
							type: "button",
							className: "dsh-cc-act",
							disabled: busy,
							onClick: () => {
								setPhase("idle");
								setError("");
							},
							children: "取消",
						}, "no"),
					],
				});
			}
			if (phase === "working") {
				return react_jsx_runtime.jsx("button", {
					type: "button",
					className: "dsh-cc-btn",
					disabled: true,
					"data-context-compressor": true,
					children: "压缩中…",
				});
			}
			if (phase === "error") {
				return react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, {
					children: [
						react_jsx_runtime.jsx("span", { className: "dsh-cc-error", children: "压缩失败：" + error }, "err"),
						react_jsx_runtime.jsx("button", {
							type: "button",
							className: "dsh-cc-act",
							disabled: busy,
							onClick: () => {
								setPhase("idle");
								setError("");
							},
							children: "重试",
						}, "retry"),
					],
				});
			}
			return react_jsx_runtime.jsx("button", {
				type: "button",
				className: "dsh-cc-btn",
				disabled: busy,
				title: busy ? "会话正忙（回复中或排队中），稍后再压缩" : "把当前对话压缩成几句话，并新建会话继续",
				"data-context-compressor": true,
				onClick: () => {
					setPhase("confirm");
				},
				children: "压缩",
			});
		});
		//#endregion

		//#region dsh-context-compressor/index.js
		/**
		 * Client plugin body: one additive entry on the
		 * `conversation.session.header.actions` list seat (session scope) — the
		 * header's title-row actions area. Nothing in the stock composition is
		 * replaced or disabled; if the renderer crashes it abdicates and the
		 * seat simply renders without the button.
		 *
		 * 0.2.0 removed `@deepseek-ai/dsh-client-runtime` and
		 * `@deepseek-ai/dsh-client-web-react` (with `bindSnapshotSelector`), so
		 * the entry takes the standard `useSession` / `sessionId` props and reads
		 * the session list non-reactively only when it needs the source title.
		 * The `sessions` runtime has no `open()` any more: navigation belongs to
		 * the Workspace UI owner, resolved lazily at click time because that
		 * package may load after this one.
		 * @param ctx - client root context.
		 */
		const inject = ["slots", "sessions"];
		function apply(ctx) {
			const sessions = ctx.get("sessions");
			const openSession = (target) => {
				const navigation = ctx.get("uiWorkspace");
				if (navigation !== void 0 && navigation !== null && typeof navigation.openSession === "function") navigation.openSession(target);
			};
			const HeaderAction = (props) => react_jsx_runtime.jsx(CompressHeaderAction, {
				...props,
				sessions,
				openSession,
			});
			ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
				name: "conversation.session.header.actions",
				id: "context-compressor",
				priority: 10,
			}, HeaderAction));
		}
		//#endregion
		exports.CompressHeaderAction = CompressHeaderAction;
		exports.compressRequest = compressRequest;
		exports.continueInFreshSession = continueInFreshSession;
		exports.currentTitle = currentTitle;
		exports.evaluateSnapshot = evaluateSnapshot;
		exports.renameSession = renameSession;
		exports.apply = apply;
		exports.inject = inject;
	return module.exports;
	}
});

//# sourceMappingURL=client.js.map
