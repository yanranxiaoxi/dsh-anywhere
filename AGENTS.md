# Container workspace

- You run inside an AlmaLinux 10 container as an unprivileged user. The workspace is `/home/node/workspace`.
- Only files under `/home/node/workspace` that the user mounts to storage survive container replacement. DSH stores its state in `/home/node/workspace/.dsh` by default, including configuration, installed profile plugins, and saved credentials. Do not commit that directory to Git. Home-directory settings and packages installed outside the mount are disposable; a symlink outside the mount does not make its target persistent.
- To reproduce required setup after a rebuild, edit `/home/node/workspace/.dsh-startup.sh`. On every container start, the container runs it with Bash from the workspace after DSH and the proxy are ready. Keep commands idempotent, noninteractive, and compatible with AlmaLinux 10. Failures are logged and do not stop the services.
- Keep durable project files and user-level tools in the mounted workspace. Do not put secrets in the startup script or ask for root access to initialize the workspace. Review changes to startup commands with the user before adding commands that download or execute third-party code.

## Repository commits

- Use Conventional Commits for new commits in this repository: `<type>: <summary>` or `<type>(<scope>): <summary>`. Choose a type that describes the change, such as `feat`, `fix`, `docs`, `refactor`, `test`, `ci`, or `chore`.
