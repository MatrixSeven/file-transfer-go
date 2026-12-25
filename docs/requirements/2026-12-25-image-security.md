# Docker 镜像与 Go 依赖安全升级

2026-12-25，基于 `main` 的 `1022e26`。本次按维护者要求更新构建环境和依赖，保留 Trivy，并用 Go 官方工具检查服务端是否调用了受影响的函数。

- Docker 和发布工作流使用 Go 1.27 系列。新版 x/crypto 和 x/sys 要求 Go 1.26，源码构建的最低版本同步更新。
- 运行镜像升级至 Alpine 3.25，构建时更新系统包。chi 升至 v5.5.0，x/crypto 升至 v0.62.0，x/sys 升至 v0.51.0。
- 修改 Dockerfile、Go 依赖文件或 Docker 工作流并推送到 main 后，GitHub Actions 在运行器内构建并扫描镜像，将 Trivy 报告上传至 Code scanning。版本标签和手动发布继续按镜像摘要扫描。独立的 govulncheck 任务按 Go 调用链检查已知漏洞，结果见该任务日志。

本地通过 Go 竞态测试、go vet、govulncheck、前端 492 项测试、类型检查和 lint。验证了 Linux ARM64 交叉编译，以及 AMD64 容器的首页、管理后台、公开接口和文件、文本、屏幕共享三类房间的创建、双方加入、双向信令与关闭。

本次只更新 GitHub 源码与扫描结果，不更新 Docker Hub 标签或线上实例。
