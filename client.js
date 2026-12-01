// Original, minimal settings UI using the installed DSH client module/slot/RPC APIs.
window.__ModuleLoader__.load({
  id: '@local/dsh-teleagent-auth',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const CHANNEL = '/dsh-teleagent-auth';
    const NS = 'teleagent-auth';
    const CONTEXT_LENGTHS = [200000, 400000, 600000, 800000, 1000000];
    const DEFAULT_CONTEXT_LENGTH = 400000;
    const DICT = {
      zh: {
        nav: 'TeleAgent 连接', title: 'TeleAgent', experimental: '实验性 · 仅文本',
        description: '直连 TeleAgent 云端，无需 TeleAgent 常驻运行。已验证文本流式、多轮和工具调用；不支持图片或结构化输出。私有协议更新可能导致连接失效。',
        hint: '首次连接或重新登录后，请先确保 TeleAgent 已登录，再由你点击连接导入本机凭据。这不是独立 OAuth；凭据到期后需重新导入。不会索取密码，也不接受从 URL 导入 token。',
        status: '连接状态', disconnected: '未连接', connecting: '连接中…', connected: '已连接', error: '连接异常', checking: '检查中…', unavailable: '状态未知',
        account: '账号（已脱敏）', expires: '有效期至', unknown: '未提供', models: '可用模型',
        connect: '连接 TeleAgent', refresh: '刷新状态', disconnect: '断开连接', open: '打开 TeleAgent', test: '测试文本',
        testLabel: '固定测试消息', testDefault: '只回复：收到', testResult: '测试回复',
        context: '上下文长度（tokens）', contextCurrent: '当前已保存', contextSelected: '选择长度', contextDefault: '默认', contextSave: '保存上下文长度', contextAuto: '自动（跟随目录）',
        contextHelp: '选择“自动”时，各模型使用 TA 下发目录里各自的上下文与输出上限（如 Xing4.1 1M/128K）；选定固定档位则对所有模型生效并优先于目录。此值只影响客户端压缩调度，不保证服务端支持；保存会重启插件。',
        contextSaved: '上下文长度已保存。插件正在重新加载，请稍后刷新状态确认；已有请求不会立即应用此更改。',
        pending: '正在处理…', testPending: '正在等待文本回复…', opened: '已请求打开 TeleAgent，请在应用中完成登录后连接。',
        timeout: '服务响应超时；操作可能仍在执行，请稍后刷新状态。', invalid: '服务响应格式不匹配，请重新加载插件。', failure: '操作失败',
      },
      en: {
        nav: 'TeleAgent connection', title: 'TeleAgent', experimental: 'Experimental · Direct cloud',
        description: 'Connect directly to the TeleAgent cloud; TeleAgent does not need to stay running. Text streaming, multi-turn chat and tool calls are verified; images and structured output are not supported. Private protocol updates may break this integration.',
        hint: 'For first connection or after signing in again, make sure TeleAgent is signed in, then explicitly click Connect to import local credentials. This is not a separate OAuth flow; expired credentials must be imported again. No password form or URL token import is used.',
        status: 'Connection', disconnected: 'Disconnected', connecting: 'Connecting…', connected: 'Connected', error: 'Connection error', checking: 'Checking…', unavailable: 'Status unknown',
        account: 'Account (masked)', expires: 'Valid until', unknown: 'Not provided', models: 'Available models',
        connect: 'Connect TeleAgent', refresh: 'Refresh status', disconnect: 'Disconnect', open: 'Open TeleAgent', test: 'Test text',
        testLabel: 'Fixed test message', testDefault: '只回复：收到 (Reply only: received)', testResult: 'Test response',
        context: 'Context length (tokens)', contextCurrent: 'Currently saved', contextSelected: 'Select length', contextDefault: 'default', contextSave: 'Save context length', contextAuto: 'Auto (follow catalog)',
        contextHelp: 'On Auto, each model uses its own catalog context and output limits (e.g. Xing4.1 1M/128K); a fixed tier applies to all models and wins over the catalog. Budget value only; not a server-side guarantee. Saving restarts the plugin.',
        contextSaved: 'Context length saved. The plugin is reloading; refresh status shortly to confirm. Existing requests do not apply this change immediately.',
        pending: 'Working…', testPending: 'Waiting for a text response…', opened: 'Requested TeleAgent to open. Sign in there, then connect.',
        timeout: 'Service timed out; the operation may still be running. Refresh status shortly.', invalid: 'Unexpected service response. Reload the plugin.', failure: 'Operation failed',
      },
    };
    const CSS = `
.ta-panel{width:100%;max-width:720px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#222);font:inherit}
.ta-card{padding:20px;border:1px solid var(--dsw-alias-border-l2,#ddd);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);display:grid;gap:18px}
.ta-head,.ta-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.ta-head h3{font-size:17px;letter-spacing:-.02em;margin:0 6px 0 0}
.ta-tag{font-size:11px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2,#ddd);border-radius:5px;color:var(--dsw-alias-label-secondary,#777)}
.ta-copy{margin:0;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary,#666)}
.ta-facts{display:grid;grid-template-columns:minmax(100px,auto) minmax(0,1fr);gap:12px 20px;margin:0;font-size:12px;padding:16px 0;border-block:1px solid var(--dsw-alias-border-l2,#ddd)}
.ta-facts dt{color:var(--dsw-alias-label-secondary,#777)}.ta-facts dd{margin:0;overflow-wrap:anywhere}
.ta-status{display:inline-flex;align-items:center;gap:7px}.ta-status::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}.ta-status.connected{color:var(--dsw-static-green-500,#248559)}
.ta-button{font:inherit;font-size:12px;padding:7px 12px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,#ccc);background:var(--dsw-alias-bg-layer-2,#fff);color:inherit;cursor:pointer}
.ta-button.primary{background:var(--dsw-static-deepseek-500,#4d6bfe);border-color:transparent;color:#fff}.ta-button:disabled{opacity:.5;cursor:not-allowed}
.ta-button:focus-visible,.ta-select:focus-visible{outline:2px solid var(--dsw-static-deepseek-500,#4d6bfe);outline-offset:3px}
.ta-context{display:grid;gap:9px;font-size:12px}.ta-context h4{margin:0;font-size:13px}.ta-select{font:inherit;padding:7px 10px;border:1px solid var(--dsw-alias-border-l2,#ccc);border-radius:7px;background:var(--dsw-alias-bg-layer-2,#fff);color:inherit}.ta-select:disabled{opacity:.5;cursor:not-allowed}
.ta-test{display:grid;gap:9px;font-size:12px}
.ta-feedback{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.65}.ta-error{color:var(--dsw-static-red-500,#c44747)}
.ta-result{max-height:320px;overflow:auto;padding:12px;border-left:2px solid var(--dsw-static-deepseek-500,#4d6bfe);background:var(--dsw-alias-bg-layer-1,transparent)}
@media(max-width:480px){.ta-card{padding:14px}.ta-facts{gap:12px}.ta-actions .ta-button{flex:1 1 auto}}
`;
    // Defense in depth: Host must never send raw credentials in status/errors.
    function safeText(value) {
      return String(value ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
        .replace(/((?:token|password|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]');
    }
    function maskAccount(label) {
      const value = safeText(label).trim();
      if (!value) return '—';
      const at = value.indexOf('@');
      if (at > 0) return value.slice(0, 1) + '•••@' + value.slice(at + 1);
      return value.slice(0, 1) + '•••' + (value.length > 4 ? value.slice(-2) : '');
    }
    function dateLabel(value, fallback) {
      if (value === null || value === undefined || value === '') return fallback;
      const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
      return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString();
    }
    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'teleagent-auth: locale');
        const t = ctx.locale.bind(NS);
        async function call(endpoint, payload) {
          let timer;
          try {
            const result = await Promise.race([
              ctx.connection.rpc.call(CHANNEL, endpoint, payload),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(t('timeout'))), endpoint === 'test' ? 210000 : endpoint === 'connect' ? 90000 : 15000);
              }),
            ]);
            if (!result || result.ok !== true) throw new Error(result?.error?.message || t('failure'));
            const value = result.value;
            if (!value || typeof value !== 'object') throw new Error(t('invalid'));
            if (['status', 'connect', 'disconnect'].includes(endpoint) && !['disconnected', 'connecting', 'connected', 'error'].includes(value.state)) throw new Error(t('invalid'));
            if (endpoint === 'test' && typeof value.text !== 'string') throw new Error(t('invalid'));
            if (['context', 'save-context'].includes(endpoint) && value.contextLength !== 'auto' && !CONTEXT_LENGTHS.includes(value.contextLength)) throw new Error(t('invalid'));
            return value;
          } finally { clearTimeout(timer); }
        }
        function Panel() {
          const [status, setStatus] = React.useState(null);
          const [pending, setPending] = React.useState('');
          const [error, setError] = React.useState('');
          const [notice, setNotice] = React.useState('');
          const [reply, setReply] = React.useState(null);
          const [currentContext, setCurrentContext] = React.useState(null);
          const [selectedContext, setSelectedContext] = React.useState(DEFAULT_CONTEXT_LENGTH);
          const contextDirty = React.useRef(false);
          const alive = React.useRef(false);
          const locked = React.useRef(false);
          const run = React.useCallback(async (endpoint, payload = null) => {
            if (locked.current) return;
            locked.current = true;
            setPending(endpoint); setError(''); setNotice('');
            if (endpoint === 'test' || endpoint === 'disconnect') setReply(null);
            try {
              if (endpoint === 'status') {
                // Read independently so a status failure does not hide context settings (or vice versa).
                const results = await Promise.allSettled([call('status', null), call('context', null)]);
                if (!alive.current) return;
                if (results[0].status === 'fulfilled') setStatus(results[0].value);
                if (results[1].status === 'fulfilled') {
                  const length = results[1].value.contextLength;
                  setCurrentContext(length);
                  if (!contextDirty.current) setSelectedContext(length);
                }
                const failed = results.find((result) => result.status === 'rejected');
                if (failed) throw failed.reason;
              } else {
                const value = await call(endpoint, payload);
                if (!alive.current) return;
                if (['connect', 'disconnect'].includes(endpoint)) setStatus(value);
                if (endpoint === 'test') setReply(value.text);
                if (endpoint === 'open') setNotice(t('opened'));
                if (endpoint === 'save-context') {
                  setCurrentContext(value.contextLength);
                  setSelectedContext(value.contextLength);
                  contextDirty.current = false;
                  setNotice(t('contextSaved'));
                }
              }
            } catch (e) {
              if (alive.current) setError(safeText(e?.message || t('failure')));
            } finally {
              locked.current = false;
              if (alive.current) setPending('');
            }
          }, []);
          React.useEffect(() => {
            alive.current = true;
            void run('status');
            return () => { alive.current = false; };
          }, []);
          React.useEffect(() => {
            if (status?.state !== 'connecting' || pending) return;
            const timer = setTimeout(() => { void run('status'); }, 1500);
            return () => clearTimeout(timer);
          }, [status, pending, run]);
          const busy = Boolean(pending) || status?.state === 'connecting';
          const button = (endpoint, label, disabled, primary = false) => h('button', {
            type: 'button', className: 'ta-button' + (primary ? ' primary' : ''),
            disabled: Boolean(pending) || disabled, onClick: () => { void run(endpoint); },
          }, pending === endpoint ? t('pending') : t(label));
          const state = status?.state || (pending === 'status' ? 'checking' : 'unavailable');
          const hostError = safeText(status?.error || '');
          return h('section', { className: 'ta-panel', 'aria-label': t('nav'), 'aria-busy': Boolean(pending) },
            h('style', null, CSS),
            h('div', { className: 'ta-card' },
              h('header', { className: 'ta-head' }, h('h3', null, t('title')), h('span', { className: 'ta-tag' }, t('experimental'))),
              h('p', { className: 'ta-copy' }, t('description')),
              h('dl', { className: 'ta-facts' },
                h('dt', null, t('status')), h('dd', null, h('span', { className: 'ta-status ' + state, role: 'status' }, t(state))),
                h('dt', null, t('account')), h('dd', null, maskAccount(status?.account?.label)),
                h('dt', null, t('expires')), h('dd', null, dateLabel(status?.account?.expiresAt, t('unknown'))),
                h('dt', null, t('models')), h('dd', null, status ? (Array.isArray(status.models) ? status.models.join(' / ') || '0' : '0') : '—')),
              h('div', { className: 'ta-actions' },
                button('connect', 'connect', busy || status?.state === 'connected', true),
                button('status', 'refresh', false),
                button('disconnect', 'disconnect', busy || !status || status.state === 'disconnected'),
                button('open', 'open', busy)),
              h('p', { className: 'ta-copy' }, t('hint')),
              h('div', { className: 'ta-context', role: 'group', 'aria-label': t('context') },
                h('h4', null, t('context')),
                h('p', { className: 'ta-copy', role: 'status' }, t('contextCurrent') + ': ' + (currentContext === null ? t('unavailable') : (currentContext === 'auto' ? t('contextAuto') : String(currentContext)))),
                h('div', { className: 'ta-actions' },
                  h('label', { className: 'ta-actions' }, t('contextSelected'),
                    h('select', {
                      className: 'ta-select', value: selectedContext, disabled: busy || currentContext === null,
                      onChange: (event) => {
                        const raw = event.target.value;
                        const length = raw === 'auto' ? 'auto' : Number(raw);
                        if (length !== 'auto' && !CONTEXT_LENGTHS.includes(length)) return;
                        contextDirty.current = true;
                        setSelectedContext(length);
                      },
                    }, [{ value: 'auto', label: t('contextAuto') }, ...CONTEXT_LENGTHS.map((length) => ({ value: length, label: String(length) + (length === DEFAULT_CONTEXT_LENGTH ? ' (' + t('contextDefault') + ')' : '') }))].map(({ value, label }) => h('option', { key: value, value: value }, label)))),
                  h('button', {
                    type: 'button', className: 'ta-button',
                    disabled: busy || currentContext === null || selectedContext === currentContext,
                    onClick: () => { void run('save-context', { contextLength: selectedContext }); },
                  }, pending === 'save-context' ? t('pending') : t('contextSave'))),
                h('p', { className: 'ta-copy' }, t('contextHelp'))),
              (error || hostError) && h('p', { className: 'ta-feedback ta-error', role: 'alert' }, error || hostError),
              notice && h('p', { className: 'ta-feedback', role: 'status' }, notice),
              h('div', { className: 'ta-test' },
                h('p', { className: 'ta-copy' }, t('testLabel') + '：' + t('testDefault')),
                h('div', { className: 'ta-actions' }, button('test', 'test', busy || status?.state !== 'connected')),
                pending === 'test' && h('p', { className: 'ta-copy', role: 'status' }, t('testPending')),
                reply !== null && h('div', { className: 'ta-result', role: 'status' }, h('p', { className: 'ta-copy' }, t('testResult')), h('pre', { className: 'ta-feedback' }, reply)))));
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'teleagent-subscription', order: 26,
          label: () => t('nav'), locale: NS,
        }, Panel));
      },
    };
  },
});
