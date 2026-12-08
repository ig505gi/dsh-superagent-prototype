# Standalone setup

Superagent needs Node, pnpm, Git and a local Paseo daemon. In Paseo, create an Agent Profile for assessment and one for execution. Both can use any available provider that supports shell commands. The providers can differ.

Git 2.26 or newer is required for `git config --show-scope`.

## Build from GitHub

Choose the GitHub repository and revision that contain the release. Install the Node and pnpm versions listed in package.json.

~~~sh
git clone https://github.com/OWNER/dsh-superagent-prototype.git /opt/superagent
cd /opt/superagent
git switch --detach RELEASE_COMMIT
pnpm install --frozen-lockfile
pnpm check
~~~

## Start one instance per project

### System service

1. Install examples/systemd/superagent@.service as a systemd template and set its User and Group to the account running Paseo.
2. Copy each JSON and environment-file example into its own directory under /etc/superagent, such as /etc/superagent/project-a/config.json and /etc/superagent/project-a/runtime.env. Use the service group for the directories and JSON files. The deployment guide gives the install commands and ownership.
3. Run the commands below.

~~~sh
sudo install -m 0644 /opt/superagent/examples/systemd/superagent@.service /etc/systemd/system/superagent@.service
sudo systemctl daemon-reload
sudo systemctl enable --now superagent@project-a.service superagent@project-b.service
sudo systemctl status superagent@project-a.service superagent@project-b.service
sudo journalctl -u superagent@project-a.service -u superagent@project-b.service
~~~

### User service

Use the account running Paseo with lingering already enabled via `loginctl enable-linger`. This setup uses no sudo. Clone and build in `$HOME/.local/share/superagent/app`, then run these commands from that directory.

~~~sh
install -d -m 0755 "$HOME/.config/systemd/user"
install -d -m 0700 "$HOME/.config/superagent"
install -m 0644 examples/systemd/superagent-user@.service "$HOME/.config/systemd/user/"
~~~

Copy each instance's JSON and environment file to `$HOME/.config/superagent/project-a.json` and `$HOME/.config/superagent/project-a.env`, using the other instance's name for its files. Set each JSON's `stateDir` to its absolute path under `$HOME/.local/state/superagent/` and set the absolute paths to its credential files in the .env file. With a custom `XDG_STATE_HOME`, use that directory for state.

~~~sh
systemctl --user daemon-reload
systemctl --user enable --now superagent-user@project-a.service superagent-user@project-b.service
systemctl --user status superagent-user@project-a.service superagent-user@project-b.service
journalctl --user -u superagent-user@project-a.service -u superagent-user@project-b.service
~~~

Give each instance a unique ID, state directory, panel port and password file. The examples use ports 3083 and 3084. Sign in to each panel, choose Profiles under **Settings → Eval** and **Settings → Execution**, then configure the project's forge account and Sources. The panel shows any setup or main session errors. Profile choices live in that instance's SQLite database.

## Keep the projects separate

- Give each instance a different DingTalk bot application. Shared Stream credentials can cause one instance to miss events.
- Subscribe each instance to different Paseo intake conversation IDs. The daemon can be shared by both instances.
- Clone a separate base repository for each project. Set **Execution → Prepare command** to the corresponding worktree command. For the sample paths, enter `sh /opt/superagent/examples/multi-instance/prepare-worktree.sh project-a` or `sh /opt/superagent/examples/multi-instance/prepare-worktree.sh project-b`. Configure the base repository paths and default branches in the script before using it.

Test login, one harmless ticket per project, the real Paseo conversation, its report, and restart recovery. Keep replacement Sources disabled until the prior reader has stopped. Pausing processing still allows intake. The deployment guide shows the config fields, credential paths and rollback steps. [Deployment](docs/006-deployment.md)

## 钉钉群前台

群成员可以在项目群里 @ 机器人提问或交办工作。普通问答、接单通知、需要人回答的问题和任务结果都回到原群。后台仍由该实例已有的 Paseo 调度员和执行器处理。

### 在钉钉中配置

1. 在钉钉开发者后台创建企业内部应用，进入 **应用能力 → 机器人**，启用机器人，填写名称等必填项，消息接收模式选 **Stream**。服务主动向钉钉建立长连接，只需出站 HTTPS 和 WebSocket。保存机器人配置。[配置企业机器人](https://open.dingtalk.com/document/dingstart/configure-the-robot-application) · [官方 Stream SDK](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs)
2. 在应用的权限管理里开通 **企业内机器人发送消息权限**（`qyapi_robot_sendmsg`），创建并发布应用版本，让使用人员在可用范围内。发布后，打开同企业的目标内部群，进入 **群设置 → 群管理 → 机器人 → 添加机器人 → 企业机器人**，选择刚发布的机器人。[群消息发送权限](https://open.dingtalk.com/document/development/the-robot-sends-a-group-message) · [添加机器人入群](https://open.dingtalk.com/document/dingstart/add-robot-to-group)
3. 记下群的 **openConversationId** 和允许发起工作的成员 **userId**。已有群可以用钉钉的 `chooseChat` 选择。如果本机已登录对应企业的 DWS 时，也可以执行 `dws chat +chat-search --query "目标群名称"`，核对返回的群名和 ID。成员 userId 可由管理员在 **通讯录 → 成员管理** 中查看，对应机器人回调里的 `senderStaffId`。[选择会话](https://open.dingtalk.com/tools/explorer/jsapi?id=10304) · [收消息字段](https://open.dingtalk.com/document/development/robot-message-type)

### 在 Superagent 中配置

1. 从应用的凭证页取得 **Client ID（AppKey）** 和 **Client Secret（AppSecret）**。将两个值分别存入服务账号可读的私有文件，在目标实例的 `runtime.env`（用户服务使用实例的 `.env`）填写绝对路径，然后重启该实例。部署示例使用以下变量。每个变量也支持去掉 `_FILE` 后通过环境提供原值，同一项只选一种方式。[环境文件示例](examples/multi-instance/runtime.env.example)

   ```dotenv
   DINGTALK_CLIENT_ID_FILE=/etc/superagent/project-a/credentials/dingtalk-client-id
   DINGTALK_CLIENT_SECRET_FILE=/etc/superagent/project-a/credentials/dingtalk-client-secret
   ```

2. 在面板 **设置 → 来源 → 钉钉** 中，将目标群的 openConversationId 填入 **接收的群**，启用并保存。在 **设置 → 评估 → 在各来源上 → 钉钉** 中，将成员 userId 加入 **能发起工作的钉钉用户** 并保存。实例应已配置项目仓库和两个 Paseo 角色。每个实例独占一套机器人应用凭据。
3. 用名单内的账号在目标群发 `@机器人 什么是同比？`。在面板核对消息来自钉钉，确认答案回到同一群、工单数没有增加。再对一个已批准的工单测试追问，用 `@机器人 回复工单 1234abcd：选 A` 回答，把示例编号换成问题通知中的编号。短号重复时可以用通知中的完整工单号。
4. 测通后，在旧入口收尾仍需回复的工单，再按需关闭旧的 **Paseo 来源** 或 **飞书来源**。旧工单仍按原会话投递。回退时重新启用旧来源，并在钉钉工单收尾后关闭钉钉来源。后台 Paseo 服务继续运行。自定义过调度或回复提示词的实例，需要在对应覆盖项中合入新版群回复说明。

**交给配置人员的信息**为目标实例、群 openConversationId、允许发起工作的成员 userId，以及服务上两个凭据文件的路径。密钥原文保存在服务端。服务从回调取得 robotCode，并在需要回群时获取应用 accessToken。

群入口接收指定群中 @ 机器人的文字、图片、富文本和引用消息。调度员可读取该机器人已收到的同群历史及已送达的直接回答，包括不同发送者的消息。私聊和机器人未收到的普通群聊记录不在此范围。

### 图片验收和回发

- 在钉钉应用权限中确认机器人消息文件下载、媒体文件上传及群消息发送接口可用。下载和上传共用 v1.0 OAuth 凭据。
- 执行器将自己生成、适合在原群展示的验收截图放进工单目录，通过 `orchestrator_report` 的 `screenshots` 参数提交相对路径。每次最多 6 张，单张 10 MB、合计 20 MB，支持 PNG、JPEG、GIF、WebP。路径或图片无效时整份报告失败。
- 调度员收到报告时可直接看图（最多 4 张，单张 4 MB、合计 8 MB），其余图片可用报告中的 `ticket/<id>/attachment/<id>` 读取。回群时使用 `orchestrator_reply` 的 `attachment_ids`，最多 6 张 PNG、JPEG 或 GIF。只允许当前工单报告的图片或所回复消息的图片；其他来源暂不支持附件回发。钉钉群收到的图片不能自动复制到 GitLab MR、PR 或 Issue。
- 回发使用钉钉媒体上传换取 media_id，再发送一条 Markdown 群消息。首次真实群验收时，确认文字和图片均在同一条消息中正确显示；如客户端不渲染 media_id，代码中另备有 `sampleImageMsg` 发送接口。

每次回群都使用应用机器人接口，工单隔天完成也可回复。钉钉群发接口未提供客户端幂等键。若钉钉已收下消息而发送方丢失响应，重试有可能在群里显示两条。[机器人收消息](https://open.dingtalk.com/document/development/robot-message-type) · [群消息发送接口](https://open.dingtalk.com/document/development/the-robot-sends-a-group-message)

附件文件保存在实例的 `stateDir/attachments`。离线维护时可在持有实例状态锁、没有进行中的读写操作的情况下显式调用 `retireUnusedAttachments`，将超过 30 天且没有活跃引用的文件移入 `retired-attachments`。服务不会定时自动回收附件。
