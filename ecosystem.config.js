module.exports = {
  apps: [{
    name: "fre-memory",
    script: "/home/kimjin/kim/Desktop/kim/01_Active_Projects/fre-memory/bootstrap-wrapper.js",
    cwd: "/home/kimjin/kim/Desktop/kim/01_Active_Projects/fre-memory",
    watch: false,
    instances: 1,
    env: {
      NODE_ENV: "production",
      PORT: "40070"
    }
  }]
};
