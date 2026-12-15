// An unhandled browser request must never reach a viewer running on the workstation.
import config from '../../../vite.config';
export default { ...config, server: { ...config.server, proxy: {} } };
