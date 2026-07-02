import { createApp } from 'vue';
import './style.css';
import ViewerApp from './viewer/ViewerApp.vue';
import { i18n } from './i18n';

const app = createApp(ViewerApp);
app.use(i18n);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[viewer] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
