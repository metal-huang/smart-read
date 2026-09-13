# 配置说明

本文档讲解构建配置，正文里的代码块包含 `#` 注释，结构解析不应被其干扰。

## 构建脚本

构建入口是 scripts/build.mjs，先清理产物目录，再依次执行类型检查与打包。

```js
# 这不是标题，是 shell 注释风格
import { build } from "esbuild";
# 也不是标题
await build({ entryPoints: ["src/index.ts"] });
```

代码块内的 # 行不参与大纲。

## 环境变量

环境变量通过 .env 文件加载，生产环境由编排平台注入。

```bash
# 注释：设置运行端口
PORT=3000
```
