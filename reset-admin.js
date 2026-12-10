/* =========================================================
 * 管理员密码重置工具（忘记密码时使用）
 * 用法：node reset-admin.js [新密码]
 * 不填新密码时，默认重置为 admin123
 * ========================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, 'data', 'config.json');
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newPwd = process.argv[2] || 'admin123';

if (!fs.existsSync(FILE)) {
  console.log('');
  console.log('还没有生成配置文件（网站从未启动过）。');
  console.log('直接双击 start.bat 启动即可，默认账号 admin / 密码 admin123');
  console.log('');
  process.exit(0);
}

let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (e) {
  fs.renameSync(FILE, FILE + '.bak');
  console.log('');
  console.log('原配置文件已损坏，已重命名为 config.json.bak');
  console.log('请重新启动网站，会生成新的默认配置（admin / admin123）。');
  console.log('');
  process.exit(0);
}

if (!Array.isArray(cfg.admins) || !cfg.admins.length) {
  cfg.admins = [{ id: 'admin', username: 'admin', password: hash(newPwd) }];
} else {
  cfg.admins.forEach((a) => {
    if (!a.id) a.id = crypto.randomBytes(8).toString('hex');
    if (!a.username) a.username = 'admin';
    a.password = hash(newPwd);
  });
}

fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2), 'utf8');

console.log('');
console.log('密码已重置为：' + newPwd);
console.log('可登录的账号：');
cfg.admins.forEach((a) => console.log('   ' + a.username));
console.log('请用浏览器打开网站后台登录，登录后建议立即修改密码。');
console.log('');
