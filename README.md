# dsh-anywhere

一个基于 **AlmaLinux 10** 的镜像运行 DSH Web 与 OAuth2 Proxy。构建时安装 `@deepseek-ai/dsh@latest` 并复制 `quay.io/oauth2-proxy/oauth2-proxy:latest` 的二进制。DSH 只监听容器内 `127.0.0.1:3080`，仅代理的 `4180` 提供给外部 HTTPS 入口。

## 快速部署（预制镜像）

无需克隆仓库或本地构建。准备好 [Keycloak 客户端和 HTTPS 反向代理](#部署配置)后，在部署目录新建 `dsh.env`（建议权限 `600`），并替换以下示例值：

```dotenv
DSH_PUBLIC_URL=https://dsh.example.com
OAUTH2_PROXY_OIDC_ISSUER_URL=https://sso.example.com/realms/team
OAUTH2_PROXY_CLIENT_ID=dsh
OAUTH2_PROXY_CLIENT_SECRET=
OAUTH2_PROXY_COOKIE_SECRET=
DSH_ALLOWED_EMAILS=alice@example.com
```

填入 Keycloak 客户端密钥，并用 `openssl rand -hex 16` 生成 Cookie 密钥。已有群组配置时，也可将 `DSH_ALLOWED_EMAILS` 换成 `DSH_ALLOWED_GROUPS`。在运行 HTTPS 反向代理的宿主机执行：

```bash
mkdir -p workspace
# 如有必要，为挂载目录授予容器用户 UID/GID 1000 写权限。
docker run -d --pull=always --name dsh-anywhere --restart unless-stopped \
  --env-file ./dsh.env -p 127.0.0.1:4180:4180 \
  -v "$PWD/workspace:/home/node/workspace:Z" \
  docker.io/yanranxiaoxi/dsh-anywhere:latest
```

DSH 状态默认保存在挂载的 `workspace/.dsh`，无需在 `dsh.env` 中设置 `DSH_HOME`。反向代理将外部域名的 HTTPS 流量转发到 `http://127.0.0.1:4180`。如果镜像仓库为私有，先对对应仓库执行 `docker login`；也可将镜像名替换为 GitLab 项目 **Deploy → Container Registry** 显示的镜像地址，并使用 `:latest` 标签。

访问配置的 HTTPS 域名，通过 Keycloak 或已启用的本地密码表单登录，即可直接进入 DSH。无需打开控制台或复制启动链接。代理会话失效时，已打开的 DSH 页面会提示「重新登录」；点击后登录并返回原页面，不会自动跳转打断当前操作。

## 部署配置

1. 在 Keycloak 创建启用 **Client authentication** 和 **Standard flow** 的 OIDC 客户端。设置精确的回调 `https://dsh.example.com/oauth2/callback`，使用 Audience mapper 让 `aud` 包含客户端 ID。使用群组名单时，配置名为 `groups` 的 client scope 和同名 Group Membership claim，将 scope 分配给客户端；如果启用了完整路径，变量里也写完整路径。
2. 将独立域名的 HTTPS 根路径转发到代理端口 `4180`。保留原始 `Host`，支持 WebSocket 升级和流式响应，并禁止外部绕过 HTTPS 入口直接访问代理端口。若配置了可信代理 IP，入口必须覆盖客户端传来的转发头。不要记录 URL 查询参数（DSH 启动链接含凭据）。
3. 在部署平台注入以下环境变量。**不要**将密钥、密码哈希或配置文件提交到版本库。

| 变量 | 用途 |
| --- | --- |
| `DSH_PUBLIC_URL` | 必填，外部 HTTPS 根地址，例如 `https://dsh.example.com` |
| `OAUTH2_PROXY_OIDC_ISSUER_URL` | 必填，Keycloak realm 的 issuer，例如 `https://sso.example.com/realms/team` |
| `OAUTH2_PROXY_CLIENT_ID`、`OAUTH2_PROXY_CLIENT_SECRET` | 必填，Keycloak 客户端凭据 |
| `OAUTH2_PROXY_COOKIE_SECRET` | 必填，使用 `openssl rand -hex 16` 生成 |
| `OAUTH2_PROXY_COOKIE_EXPIRE` | 可选，代理 Cookie 有效期，默认 `12h` |
| `OAUTH2_PROXY_COOKIE_REFRESH` | 可选，续期间隔；仅启用 Keycloak 时默认 `2m`，启用本地密码表单时必须为 `0`（默认） |
| `DSH_ALLOWED_GROUPS` | 逗号分隔的群组，例如 `/engineering/dsh,/ops` |
| `DSH_ALLOWED_EMAILS` | 逗号分隔的 Keycloak 邮箱，例如 `alice@example.com,bob@example.com` |
| `DSH_LOGIN_BUTTON_TEXT` | 可选，OIDC 登录按钮的完整文字；默认 `使用 Keycloak 登录`，例如 `使用公司账号登录` |
| `DSH_LOCAL_HTPASSWD_B64` | 可选，本地 bcrypt 账号文件的 Base64 编码；不设置则禁用密码表单 |
| `DSH_TRUSTED_PROXY_IPS` | 可选，逗号分隔的受信入口代理地址或 CIDR；设置后才接受其转发头 |
| `DSH_OIDC_CA_B64` | 可选，Keycloak 使用私有 CA 时，提供 Base64 编码的 PEM CA 证书 |
| `DSH_HOME` | 可选，覆盖 DSH 状态目录；默认为 `/home/node/workspace/.dsh` |
| `DEEPSEEK_API_KEY` | 可选，传给 DSH 的模型凭据 |

Keycloak 至少配置一种名单；同时配置时须同时匹配**任一允许群组**和**任一允许邮箱**。本地密码账号独立授权，不查 Keycloak 名单；Keycloak 仍须可用以完成代理启动。可用 `htpasswd -nB alice | base64 -w0` 交互生成本地账号变量；Base64 不是加密。

仅使用 Keycloak 时，超过续期间隔后的下一次请求会触发 OAuth2 Proxy 刷新令牌，成功后 Cookie 有效期重新起算。续期间隔应短于 Keycloak 的访问令牌有效期和 Cookie 有效期；`0` 表示关闭。打开页面时，后台会话检查也可能触发续期，不是严格的空闲超时。Keycloak 的会话上限、刷新令牌过期或撤销仍会要求重新登录。若同时启用本地密码表单，为避免 OAuth2 Proxy 的 OIDC 刷新验证使本地会话提前失效，两种登录均关闭自动续期。

DSH 仍使用自己的会话 Cookie。浏览器打开首页时，如果该 Cookie 缺失或失效，容器内的桥接层会先确认 OAuth2 Proxy 会话有效，再向本地 DSH 兑换 Cookie；启动令牌不会发给浏览器。所有授权用户共享同一套 DSH 权限和工作区，请勿挂载宿主机凭据、Docker socket 或无关目录。

如需从源码构建，在仓库目录执行 `docker build --pull --no-cache -t dsh-anywhere .`，然后使用上面的启动命令，将镜像名替换为 `dsh-anywhere`，并去掉 `--pull=always`。

远程 Web 页面会在未登录 DeepSeek 账号时隐藏左下角「更多」菜单中的「登录」和「意见反馈」，保留「设置」。DeepSeek 账号登录不支持非回环反向代理；隐藏菜单项不影响 API Key 配置或外层的 Keycloak 和本地密码登录，也不会禁用 DSH 账号功能。

## AI 提示与启动脚本

- 镜像内置 [AGENTS.md](./AGENTS.md)，由 DSH 作为全局说明在新会话的首个请求中加载，不会覆盖挂载项目自己的 `AGENTS.md`。
- 挂载 `/home/node/workspace` 后，默认的 `.dsh` 目录会随工作区保留，包括配置、已安装的 profile 插件和保存的凭据。请勿将 `.dsh` 提交到 Git，并限制其访问权限。工作区之外的文件不会随容器保留。
- 从旧版升级时，原来的 `/home/node/.dsh`（包括独立 `dsh-state` 卷内的内容）不会自动迁移。如需保留旧数据，请在替换旧容器前备份并复制到宿主机的 `workspace/.dsh`，确保容器用户 UID/GID `1000` 可读写。
- 首次启动时，自动从模板创建 `workspace/.dsh-startup.sh`；已有脚本不会被覆盖。用户和 AI 都可编辑。每次容器启动（包括重启和重建），等 DSH 与 OAuth2 Proxy 就绪后，才以普通用户身份在工作区执行脚本。脚本不阻塞服务；失败仅记日志，容器继续运行，不会自动重试。命令应可重复运行、无需交互，且不要写入密钥。只挂载可信的工作区，并像审查应用代码一样审查脚本改动。
- 例如，需要在每次启动时创建项目缓存目录，可在脚本中添加 `mkdir -p .cache/my-tool`。脚本里的 `export` 仅影响脚本自身及其子进程；DSH 所需的环境变量请通过容器环境注入。

## Unraid：修复工作区权限

如果 DSH 报 `EACCES`，无法在 `/home/node/workspace/.dsh` 下创建目录，请在 **Unraid 宿主机终端**运行以下脚本。将 `ws` 改为 Docker 模板中映射到 `/home/node/workspace` 的实际宿主机路径。

```bash
ws=/mnt/user/appdata/dsh-anywhere/workspace

chown 1000:1000 "$ws"
chmod 755 "$ws"

if [ -d "$ws/.dsh" ]; then
  chown -R 1000:1000 "$ws/.dsh"
  find "$ws/.dsh" -type d -exec chmod 700 {} +
  if [ -f "$ws/.dsh/.credentials.yaml" ]; then
    chmod 600 "$ws/.dsh/.credentials.yaml"
  fi
fi
```

修复后，从 Unraid 的 Docker 页面重启容器。脚本只递归修改 `.dsh`，不会递归修改工作区的项目文件。目录需要执行权限才能进入：工作区用 `755`，`.dsh` 目录用 `700`，只有凭据**文件** `.credentials.yaml` 用 `600`。Unraid 挂载模式选择普通「读写」即可；「读写-从属」和「读写-共享」不会修复文件权限。

## GitLab 镜像构建

启用 GitLab 项目的 **Container Registry**。构建镜像的 Runner 必须支持 [rootless BuildKit](https://docs.gitlab.com/ci/docker/using_buildkit/#buildkit-rootless)，并具有 `linux`、`docker`、`amd64`、`mpc` 四个标签。其他作业默认只要求 `linux` 和 `docker`。每次推送 `main` 都只构建一次，并将同一镜像推送到两个仓库，均使用 `latest` 标签：

- GitLab Container Registry：`$CI_REGISTRY_IMAGE:latest`
- Docker Hub：`docker.io/yanranxiaoxi/dsh-anywhere:latest`

在 Docker Hub 创建 `yanranxiaoxi/dsh-anywhere` 仓库，并在 GitLab 的 **Settings → CI/CD → Variables** 添加：

- `DOCKERHUB_USERNAME`：`yanranxiaoxi`。
- `DOCKERHUB_PASSWORD`：建议填入 Docker Hub 具有 **Read & Write** 权限的个人访问令牌。将变量设为 **Masked and hidden**，关闭变量展开；若 `main` 是受保护分支，也勾选 **Protect variable**。

这两个变量只控制 Docker Hub 登录凭据，不改变推送目标。GitLab 容器仓库使用内置凭据，无需额外设置。

`main` 仍支持手动和定时构建；如需设置定时任务，在 **Build → Pipeline schedules → New schedule** 选择 `main` 和所需 Cron 周期。每次构建均拉取最新基础镜像并禁用构建缓存。两个仓库独立接收推送，失败的流水线仍可能已经更新其中一个仓库。流水线不会重启运行中的容器；部署端需另行拉取并重建容器。
