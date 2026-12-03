// Exercise the shipped Viewer entry point on this workstation's loopback interface.
const { Server } = require('node:net');
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  if (args[0]?.host === '0.0.0.0') args[0] = { ...args[0], host: '127.0.0.1' };
  return listen.apply(this, args);
};
