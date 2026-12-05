# dsh-anywhere

一个基于 **AlmaLinux 10** 的镜像运行 DSH Web 与 OAuth2 Proxy。构建时安装 `@deepseek-ai/dsh@latest` 并复制 `quay.io/oauth2-proxy/oauth2-proxy:latest` 的二进制。DSH 只监听容器内 `127.0.0.1:3080`，仅代理的 `4180` 提供给外部 HTTPS 入口。

## 部署

1. 在 Keycloak 创建启用 **Client authentication** 和 **Standard flow** 的 OIDC 客户端。设置精确的回调 `https://dsh.example.com/oauth2/callback`，使用 Audience mapper 让 `aud` 包含客户端 ID。使用群组名单时，配置名为 `groups` 的 client scope 和同名 Group Membership claim，将 scope 分配给客户端；如果启用了完整路径，变量里也写完整路径。
2. 将独立域名的 HTTPS 根路径转发到代理端口 `4180`。保留原始 `Host`，支持 WebSocket 升级和流式响应，并禁止外部绕过 HTTPS 入口直接访问代理端口。若配置了可信代理 IP，入口必须覆盖客户端传来的转发头。不要记录 URL 查询参数（DSH 启动链接含凭据）。
3. 在部署平台注入以下环境变量。**不要**将密钥、密码哈希或配置文件提交到版本库。

| 变量 | 用途 |
| --- | --- |
| `DSH_PUBLIC_URL` | 必填，外部 HTTPS 根地址，例如 `https://dsh.example.com` |
| `OAUTH2_PROXY_OIDC_ISSUER_URL` | 必填，Keycloak realm 的 issuer，例如 `https://sso.example.com/realms/team` |
| `OAUTH2_PROXY_CLIENT_ID`、`OAUTH2_PROXY_CLIENT_SECRET` | 必填，Keycloak 客户端凭据 |
| `OAUTH2_PROXY_COOKIE_SECRET` | 必填，使用 `openssl rand -hex 16` 生成 |
| `DSH_ALLOWED_GROUPS` | 逗号分隔的群组，例如 `/engineering/dsh,/ops` |
| `DSH_ALLOWED_EMAILS` | 逗号分隔的 Keycloak 邮箱，例如 `alice@example.com,bob@example.com` |
| `DSH_LOCAL_HTPASSWD_B64` | 可选，本地 bcrypt 账号文件的 Base64 编码；不设置则禁用密码表单 |
| `DSH_TRUSTED_PROXY_IPS` | 可选，逗号分隔的受信入口代理地址或 CIDR；设置后才接受其转发头 |
| `DSH_OIDC_CA_B64` | 可选，Keycloak 使用私有 CA 时，提供 Base64 编码的 PEM CA 证书 |
| `DSH_HOME`、`DEEPSEEK_API_KEY` | 可选，传给 DSH 的状态目录和模型凭据 |

Keycloak 至少配置一种名单；同时配置时须同时匹配**任一允许群组**和**任一允许邮箱**。本地密码账号独立授权，不查 Keycloak 名单；Keycloak 仍须可用以完成代理启动。可用 `htpasswd -nB alice | base64 -w0` 交互生成本地账号变量；Base64 不是加密。

```bash
docker build --pull --no-cache -t dsh-anywhere .
mkdir -p workspace
# 如有必要，为挂载目录授予容器用户 UID/GID 1000 写权限。
docker run -d --name dsh-anywhere --restart unless-stopped \
  --env-file ./dsh.env -p 127.0.0.1:4180:4180 \
  -v "$PWD/workspace:/home/node/workspace:Z" \
  dsh-anywhere
```

先访问域名，通过 Keycloak 或本地密码表单登录。首次登录 DSH 时，由部署管理员运行 `docker exec dsh-anywhere cat /run/dsh-anywhere/launch-url` 获取当前实例的链接，再通过私密渠道交给授权用户。链接不写入容器日志。DSH 自有 Cookie，从而无需每次都打开链接；这不是单点登录。所有授权用户共享同一套 DSH 权限和工作区，请勿挂载宿主机凭据、Docker socket 或无关目录。

## AI 提示与启动脚本

- 镜像内置 [AGENTS.md](./AGENTS.md)，由 DSH 作为全局说明在新会话的首个请求中加载，不会覆盖挂载项目自己的 `AGENTS.md`。
- 只有挂载到 `/home/node/workspace` 的文件会在重建后保留。默认 DSH 状态、工作区外安装的软件和用户设置会随旧容器消失。对已有部署，原来的独立 `dsh-state` 卷不会自动迁移。
- 首次启动时，自动从模板创建 `workspace/.dsh-startup.sh`；已有脚本不会被覆盖。用户和 AI 都可编辑。每次容器启动（包括重启和重建），等 DSH 与 OAuth2 Proxy 就绪后，才以普通用户身份在工作区执行脚本。脚本不阻塞服务；失败仅记日志，容器继续运行，不会自动重试。命令应可重复运行、无需交互，且不要写入密钥。只挂载可信的工作区，并像审查应用代码一样审查脚本改动。
- 例如，需要在每次启动时创建项目缓存目录，可在脚本中添加 `mkdir -p .cache/my-tool`。脚本里的 `export` 仅影响脚本自身及其子进程；DSH 所需的环境变量请通过容器环境注入。

## GitLab 镜像构建

启用 GitLab 项目的 **Container Registry**。构建镜像的 Runner 必须支持 [rootless BuildKit](https://docs.gitlab.com/ci/docker/using_buildkit/#buildkit-rootless)，并具有 `linux`、`docker`、`amd64`、`mpc` 四个标签。其他作业默认只要求 `linux` 和 `docker`。每次推送 `main` 都只构建一次，并将同一镜像推送到两个仓库，均使用 `latest` 标签：

- GitLab Container Registry：`$CI_REGISTRY_IMAGE:latest`
- Docker Hub：`docker.io/yanranxiaoxi/dsh-anywhere:latest`

在 Docker Hub 创建 `yanranxiaoxi/dsh-anywhere` 仓库，并在 GitLab 的 **Settings → CI/CD → Variables** 添加：

- `DOCKERHUB_USERNAME`：`yanranxiaoxi`。
- `DOCKERHUB_PASSWORD`：建议填入 Docker Hub 具有 **Read & Write** 权限的个人访问令牌。将变量设为 **Masked and hidden**，关闭变量展开；若 `main` 是受保护分支，也勾选 **Protect variable**。

这两个变量只控制 Docker Hub 登录凭据，不改变推送目标。GitLab 容器仓库使用内置凭据，无需额外设置。

`main` 仍支持手动和定时构建；如需设置定时任务，在 **Build → Pipeline schedules → New schedule** 选择 `main` 和所需 Cron 周期。每次构建均拉取最新基础镜像并禁用构建缓存。两个仓库独立接收推送，失败的流水线仍可能已经更新其中一个仓库。流水线不会重启运行中的容器；部署端需另行拉取并重建容器。
