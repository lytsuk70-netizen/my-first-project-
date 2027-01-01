/**
 * 01.01.2027 Юрій «Чого чорний екран»: an error while drawing a screen took the whole app away (black screen).
 * Now the error is caught: the person sees what happened and a button to open the app again, and the error is sent
 * to the server (GET /api/client-errors shows it), so the cause can be found and fixed.
 */
import { Component, type ReactNode } from 'react';

export function reportError(where: string, e: unknown) {
  try {
    const err = e as any;
    const body = JSON.stringify({ where, message: String(err?.message ?? err ?? '?').slice(0, 2000), stack: String(err?.stack ?? '').slice(0, 8000) });
    fetch('/api/client-error', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'groshi-ok' }, body }).catch(() => {});
  } catch { /* never throw from here */ }
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { err: unknown }> {
  state = { err: null as unknown };
  static getDerivedStateFromError(err: unknown) { return { err }; }
  componentDidCatch(err: unknown, info: { componentStack?: string | null }) {
    reportError('screen', Object.assign(new Error(String((err as any)?.message ?? err)), { stack: String((err as any)?.stack ?? '') + '\n' + (info?.componentStack ?? '') }));
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div style={{ padding: '80px 24px', color: '#fff', background: '#000', minHeight: '100vh', textAlign: 'center' }}>
        <div style={{ fontSize: 20, marginBottom: 12 }}>Щось пішло не так</div>
        <div style={{ color: '#999', fontSize: 15, marginBottom: 28 }}>Ваші записи на місці. Натисніть кнопку, щоб відкрити застосунок знову.</div>
        <button className="btn primary" style={{ fontSize: 17, padding: '14px 28px' }} onClick={() => location.reload()}>Відкрити знову</button>
        <div style={{ color: '#555', fontSize: 12, marginTop: 28, wordBreak: 'break-word' }}>{String((this.state.err as any)?.message ?? this.state.err)}</div>
      </div>
    );
  }
}
