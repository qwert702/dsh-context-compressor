window.__ModuleLoader__.load({
	id: "dsh-context-compressor",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");
		let webReact = require("@deepseek-ai/dsh-client-web-react");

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

		//#region dsh-context-compressor/HeaderAction.js
		/**
		 * The conversation-header "压缩上下文" action. Idle it is a single
		 * button; clicking swaps it for an inline confirm ("新建会话并注入摘要，
		 * 继续当前对话？"). Confirming calls the host, then refreshes the session
		 * list and opens the fresh session — the old one stays in the sidebar as
		 * full history. Failures render an inline error with a retry.
		 * @param props.useSession - session-scope snapshot selector (standard prop).
		 * @param props.sessions - the client sessions runtime (captured in apply).
		 * @param props.useSessions - list snapshot selector built from sessions.list.
		 */
		const CompressHeaderAction = react.memo(function CompressHeaderAction({ useSession, sessions, useSessions }) {
			const snapshot = useSession((s) => s);
			const oldTitle = useSessions((s) => {
				const current = s.current;
				const summary = current === void 0 ? void 0 : s.byId[current];
				const title = summary === void 0 ? void 0 : summary.title;
				return typeof title === "string" ? title : "";
			});
			const sessionId = snapshot.sessionId;
			const hasContent = snapshot.blank === false;
			const running = snapshot.running === true;
			const [phase, setPhase] = react.useState("idle");
			const [error, setError] = react.useState("");

			// Reset to idle when the session identity changes (e.g. after open()).
			react.useEffect(() => {
				setPhase("idle");
				setError("");
			}, [sessionId]);

			if (!hasContent) return null;

			const run = async () => {
				setPhase("working");
				setError("");
				try {
					const data = await compressRequest(sessionId);
					await sessions.refresh();
					sessions.open(data.newSessionId);
					// Best-effort: carry the old title forward so the sidebar row
					// stays recognizable. Any failure here is non-fatal.
					try {
						const title = oldTitle.trim();
						if (title !== "") {
							const face = sessions.binding(data.newSessionId)?.session;
							if (face !== void 0) await face.rename(title + " · 续");
						}
					} catch {}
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
							disabled: running,
							onClick: () => {
								run();
							},
							children: "确认",
						}, "yes"),
						react_jsx_runtime.jsx("button", {
							type: "button",
							className: "dsh-cc-act",
							disabled: running,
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
							disabled: running,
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
				disabled: running,
				title: running ? "正在回复中，稍后再压缩" : "把当前对话压缩成几句话，并新建会话继续",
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
		 * @param ctx - client root context.
		 */
		const inject = ["slots", "sessions"];
		function apply(ctx) {
			const sessions = ctx.get("sessions");
			const bindSnapshotSelector = webReact.bindSnapshotSelector;
			const useSessions = bindSnapshotSelector(sessions.list);
			const HeaderAction = (props) => react_jsx_runtime.jsx(CompressHeaderAction, {
				...props,
				sessions,
				useSessions,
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
		exports.apply = apply;
		exports.inject = inject;
	return module.exports;
	}
});

//# sourceMappingURL=client.js.map
