import { createApp } from 'vue';
import './style.css';
import './admin.css';
import AdminRoot from './admin/AdminRoot.vue';
import { i18n } from './i18n';
import { initTheme } from './composables/useTheme';

initTheme();
const app: ReturnType<typeof createApp> = createApp(AdminRoot);
app.use(i18n);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[admin] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
