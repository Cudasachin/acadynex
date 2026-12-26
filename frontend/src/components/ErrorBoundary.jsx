import React from 'react';
import Button from './Button';

// A failed chunk load means the deployed bundle is newer than the copy of the
// page the browser is holding. Reloading is the only cure, so it gets its own
// screen instead of the generic "something failed" message.
const CHUNK_ERROR_PATTERN =
  /dynamically imported module|Importing a module script failed|Failed to fetch dynamically|Loading chunk \d+ failed/i;

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, reloadable: false };
    this.reload = this.reload.bind(this);
  }

  static getDerivedStateFromError(error) {
    return {
      error,
      reloadable: CHUNK_ERROR_PATTERN.test(String(error?.message || error)),
    };
  }

  componentDidCatch(error, errorInfo) {
    console.error('Unhandled UI error:', error, errorInfo?.componentStack);
  }

  reload() {
    window.location.reload();
  }

  render() {
    const { error, reloadable } = this.state;

    if (!error) return this.props.children;

    if (reloadable) {
      return (
        <div className="min-h-dvh grid place-items-center bg-canvas p-6">
          <div className="max-w-md w-full bg-card border border-hair rounded-card shadow-e-card p-6 text-center">
            <h1 className="text-h4 font-bold text-ink">A new version was just published</h1>
            <p className="text-sm text-ink-2 mt-2">
              Your browser is holding an out-of-date copy of the page. Reloading
              finishes whatever you were doing — no data is lost.
            </p>
            <Button variant="primary" size="lg" className="mt-4" onClick={this.reload}>
              Reload now
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-dvh grid place-items-center bg-canvas p-6">
        <div className="max-w-md w-full bg-card border border-hair rounded-card shadow-e-card p-6">
          <h1 className="text-h4 font-bold text-ink">Something on this page failed</h1>
          <p className="text-sm text-ink-2 mt-2">
            You can go back to the dashboard safely. If it keeps happening, send
            this detail to your administrator.
          </p>
          <pre className="mt-3 max-h-32 overflow-auto rounded-ctrl bg-inset p-3 text-micro text-ink-3 whitespace-pre-wrap break-words">
            {String(error?.message || error)}
          </pre>
          {/* A plain anchor, not a router Link: this screen renders outside the
              router, and a full navigation is what clears the broken tree. It
              carries the primary Button recipe so the two actions match. */}
          <div className="mt-4 flex flex-wrap gap-2">
            <a
              href="/dashboard"
              className="inline-flex h-11 shrink-0 items-center justify-center rounded-pill bg-acc px-5 text-body-sm font-semibold text-on-acc shadow-e-pill transition-colors duration-160 ease-soft hover:bg-acc-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc max-sm:min-h-11"
            >
              Back to dashboard
            </a>
            <Button variant="secondary" size="lg" onClick={this.reload}>
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
