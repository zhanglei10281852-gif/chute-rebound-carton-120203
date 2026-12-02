# 分拣滑道的弹跳窗口与合箱凭条

行程边使用正整数时间。beam phase=in/out 是观测位置，不能自行代表进箱。sealed 是实际封箱。buffer 属于两支路时独占。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
