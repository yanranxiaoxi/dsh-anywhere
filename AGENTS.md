# Container workspace

- You run inside an AlmaLinux 10 container as an unprivileged user. The workspace is `/home/node/workspace`.
- Only files under `/home/node/workspace` that the user mounts to storage survive container replacement. Files elsewhere, including the default DSH state, home-directory settings, and packages installed into the container, are disposable. A symlink into another directory does not make that directory persistent.
- To reproduce required setup after a rebuild, edit `/home/node/workspace/.dsh-startup.sh`. On every container start, the container runs it with Bash from the workspace after DSH and the proxy are ready. Keep commands idempotent, noninteractive, and compatible with AlmaLinux 10. Failures are logged and do not stop the services.
- Keep durable project files and user-level tools in the mounted workspace. Do not put secrets in the startup script or ask for root access to initialize the workspace. Review changes to startup commands with the user before adding commands that download or execute third-party code.
