const get = (id) => document.getElementById(id);
const address = get('endpoint');
let lastMode;
function render(state) {
  const busy = state.mode === 'connecting';
  const connected = state.mode === 'viewer';
  get('setup').hidden = connected;
  get('tools').hidden = !connected;
  get('origin').textContent = state.origin;
  if (busy || (state.mode === 'settings' && lastMode !== 'settings' && state.endpoint)) {
    address.value = state.endpoint;
  }
  address.disabled = busy;
  get('cancel').hidden = !busy;
  get('connect').disabled = busy;
  get('connect').textContent = busy ? '正在连接…' : '连接';
  get('error').hidden = !state.error;
  get('error').textContent = state.error;
  if (state.mode === 'settings' && lastMode !== 'settings') address.focus();
  lastMode = state.mode;
}
window.server.onState(render);
window.server.state().then(render);
get('connection').addEventListener('submit', (event) => {
  event.preventDefault();
  void window.server.connect(address.value);
});
get('switch').onclick = get('cancel').onclick = () => window.server.settings();
get('reload').onclick = () => window.server.reload();
