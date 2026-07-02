import { createApp } from 'vue';
import './style.css';
import AdminApp from './admin/AdminApp.vue';
import { i18n } from './i18n';

const app = createApp(AdminApp);
app.use(i18n);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[admin] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
