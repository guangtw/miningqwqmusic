# 服务器邮件通道

本文说明事务邮件通道。会员申请、人数控制、持久邮件任务与邮箱辅助登录见 [会员申请](membership-application.md) 和 [调度设计](membership-admission-design.md)；申请与自动发放默认关闭。本轮没有修改前端视觉。

账户服务使用 Nodemailer（需要 Node 20+；生产使用 Node 24）通过 SMTP 发送品牌 HTML 通知，同时附带可独立阅读的纯文本版本。阿里云邮件推送使用华东 1（杭州）的触发邮件地址和 `smtpdm.aliyun.com:465`。登录、改密、会员申请验证码和邀请通知共用这一发信地址，TLS 连接校验服务器证书。587 等非直接 TLS 连接强制 STARTTLS，配置不得用 `SMTP_SECURE=false` 连接 465。

## 私有配置

实际配置保存在 `/www/wwwroot/miningqwqmusic/shared/mail.env`，root 所有、权限 600。账户服务的私有 `.env` 中只引用 `ACCOUNT_MAIL_ENV_FILE=/www/wwwroot/miningqwqmusic/shared/mail.env`。发布继续复用这份配置，凭证不进入源代码、归档、GitHub、命令参数或日志。文件缺失、权限过宽或字段不完整时，邮件操作安全失败；其他账户功能继续运行。

配置字段为 `SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_USER`、`SMTP_PASS`、`MAIL_FROM_NAME`、`MAIL_FROM_ADDRESS`。`SMTP_USER` 和 `MAIL_FROM_ADDRESS` 均使用控制台中的完整发信地址，`SMTP_PASS` 使用该地址专用的 SMTP 密码。`MAIL_TEST_RECIPIENT` 只用于运维自测，设置为可实际收信的维护者邮箱，缺省沿用发件地址。切换服务商或轮换凭证时更新私有文件即可，后续调用读取最新配置。

## 服务端接口

- `GET /api/account/admin/mail`：管理员查看是否配置及公开的发件地址/服务器信息，不返回授权码、认证用户名或配置文件路径。
- `POST /api/account/admin/mail/verify`：管理员验证 SMTP 认证，不发邮件；并发调用共享一次验证，成功缓存 30 秒。普通用户返回 403，未登录返回 401，响应禁止缓存。
- 内部 `sendTransactionalMail({to, subject, text})`：调用方仍只提供单个收件人、标题与纯文本；服务端自动套用品牌 HTML 模板并生成纯文本兼容版。所有动态内容转义，头部换行、调用方附件/HTML、文件/URL 读取仍被拒绝。没有公开的任意收件人发送 API。

## 唱片行品牌邮件

模板沿用网站的纸白 `#f3f2ee`、墨黑 `#111111` 与唱片封套陶土色 `#a8553a`，复用网站 `public/icons/icon-192.png` 的 M 字唱片图标；账号服务包内固定副本为 `src/lib/mail/assets/mining-mark.png`。该图标以 Buffer + CID 内嵌，邮件不访问外部图片、字体或追踪像素。客户端禁用图片时，文字品牌名、正文与站点链接依然可读。

布局采用展示用表格和内联 CSS，含 640px 桌面版、手机排版与支持客户端的深色配色。CTA 仅指向固定的 `https://echo.miningqwq.cn`，不会生成不存在的申请链接。实际邮件显示仍取决于收件客户端的 HTML/CSS 支持。

`node scripts/preview-mail.mjs <绝对输出目录>` 离线生成自包含 `brand-mail.html` 和标准 MIME `brand-mail.eml`，使用虚构的 `preview@example.test` 地址，无需 SMTP 配置，不联网发信。`--send-test` 会发送这一品牌预览样式到配置的自测收件箱，每次实际发信仍须用户明确授权。

会员申请和邮箱辅助登录通过持久任务调用内部发送函数，自动发放取决于管理开关。仅配置SMTP不代表会员申请已开放。

## 域名与投递记录

发信子域为 `notify.miningqwq.cn`。在 Cloudflare 保留阿里云控制台给出的 SPF、2048 位 DKIM、DMARC 和 MX 记录。在阿里云杭州区域的投递详情中按发件地址、收件地址和时间查询退信或投递结果。SMTP 返回接受后仍需检查投递结果，登录和改密也可以通过相应的账号审计事件核验。

## 运维与验收

在账户服务的发布目录执行 `node scripts/mail-channel.mjs --verify`，只验证连接、证书和认证。执行 `--send-test` 时，仅向配置中的自测收件箱发送一封固定内容测试邮件，不接受命令行收件人，不生成会员码。不得把发送测试加入自动部署；只有得到用户明确指示才实际发信。

候选和正式验收共用服务器私有的 SMTP 成功回执。账户提交、账户环境文件和邮件配置均相同时，24 小时内直接复用成功结果。超过 24 小时会重新认证，遇到认证拒绝后等待 15 秒再试。两次都被拒绝时，只有相同配置在最近 7 天内通过过认证才允许带 `SMTP_AUTH_WARNING` 发布；告警不会延长成功回执的有效期。首次部署、配置变化、账户代码变化或距成功已满 7 天都需要真实认证成功。检查仅验证 SMTP 认证，邮件投递状态以实际投递结果为准。
