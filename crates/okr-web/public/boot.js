// External wasm-bindgen boot loader. Kept external (not inline) so the dashboard CSP
// needs only 'self' and 'wasm-unsafe-eval' for the module script.
import init, * as bindings from '/okr-web.js';

window.wasmBindings = bindings;

try {
  const wasm = await init({ module_or_path: '/okr-web_bg.wasm' });
  dispatchEvent(new CustomEvent('TrunkApplicationStarted', { detail: { wasm } }));
} catch (error) {
  dispatchEvent(new CustomEvent('TrunkApplicationStartupFailed', { detail: { error } }));
  throw error;
}
