import { createApp } from 'vue';
import './style.css';
import ViewerApp from './viewer/ViewerApp.vue';

const app = createApp(ViewerApp);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[viewer] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
