import { createApp } from 'vue';
import './style.css';
import AdminApp from './admin/AdminApp.vue';

const app = createApp(AdminApp);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[admin] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
