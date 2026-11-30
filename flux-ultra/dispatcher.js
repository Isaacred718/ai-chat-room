// The Ultra page's one Flux dispatcher. Plain script: attaches to this page's
// `Flux` namespace. Same class as flux/dispatcher.js. The two pages have
// separate JS contexts, so they share no instance.
((root) => {
  const Flux = root.Flux || (root.Flux = {});

  class Dispatcher {
    constructor() {
      this._callbacks = new Map(); // token -> callback
      this._pending = new Set();
      this._handled = new Set();
      this._endListeners = new Set();
      this._lastId = 0;
      this._action = null;
    }

    register(callback) {
      const token = "ID_" + ++this._lastId;
      this._callbacks.set(token, callback);
      return token;
    }

    isDispatching() { return this._action !== null; }

    dispatch(action) {
      if (this.isDispatching()) throw new Error("Cannot dispatch in the middle of a dispatch");
      this._pending.clear();
      this._handled.clear();
      this._action = action;
      try {
        for (const token of this._callbacks.keys()) {
          if (!this._pending.has(token)) this._invoke(token);
        }
      } finally {
        this._action = null;
      }
      // Every store is up to date here, so the view can render each pane once.
      this._endListeners.forEach((fn) => fn());
    }

    waitFor(tokens) {
      if (!this.isDispatching()) throw new Error("waitFor must run during a dispatch");
      for (const token of tokens) {
        if (this._pending.has(token)) {
          if (!this._handled.has(token)) throw new Error("Circular waitFor on " + token);
          continue;
        }
        if (!this._callbacks.has(token)) throw new Error("Unknown dispatch token " + token);
        this._invoke(token);
      }
    }

    // Runs after a dispatch cycle completes. Returns an unsubscribe function.
    onDispatchEnd(fn) {
      this._endListeners.add(fn);
      return () => this._endListeners.delete(fn);
    }

    _invoke(token) {
      this._pending.add(token);
      this._callbacks.get(token)(this._action);
      this._handled.add(token);
    }
  }

  Flux.AppDispatcher = new Dispatcher();
})(typeof window !== "undefined" ? window : globalThis);
