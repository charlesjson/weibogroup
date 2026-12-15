import { createApp } from 'vue';
import './style.css';
import ViewerRoot from './viewer/ViewerRoot.vue';
import { i18n } from './i18n';
import { initTheme } from './composables/useTheme';
import { initBubbleStyle } from './composables/useBubbleStyle';

initTheme();
initBubbleStyle();
const app: ReturnType<typeof createApp> = createApp(ViewerRoot);
app.use(i18n);
app.config.errorHandler = (err, _instance, info) => {
  console.error('[viewer] unhandled Vue error:', err, 'info:', info);
};
app.mount('#app');
