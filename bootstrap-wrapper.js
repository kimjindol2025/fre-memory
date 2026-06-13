// bootstrap-wrapper.js — fre-memory
const http = require("http");
const servers = [];
const origListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  servers.push(this);
  this.on("listening", () => { if (process.send) process.send("ready"); });
  return origListen.apply(this, args);
};
process.on("SIGINT", () => {
  Promise.all(servers.map((s) => new Promise((r) => s.close(r)))).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 4500);
});
process.argv = ["node", "/home/kimjin/freelang-v11/bootstrap.js", "run", "/home/kimjin/kim/Desktop/kim/01_Active_Projects/fre-memory/server.fl"];
require("/home/kimjin/freelang-v11/bootstrap.js");
