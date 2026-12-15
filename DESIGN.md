# File Hub 界面规范

电脑端并列显示上传队列与共享文件，手机端在发送区提供直达列表的入口。首屏优先显示当前地址的适用范围和分享操作。

- 浅色与深色主题使用同一组语义颜色。默认跟随系统，用户手动切换后在当前浏览器记住偏好。
- 上传进度区分等待、传输、暂停、校验、重选原文件、重试及完成。刷新后的恢复提示使用服务器已确认的字节数。
- 文件名可打开详情。桌面显示来源、大小与时间，窄屏将大小并入来源一行，保留勾选、下载和删除操作。
- 局域网与公网链接使用不同提示。二维码保留白色静区、方形定位图形和清晰对比，提供文本链接与复制操作。
- 弹窗可用 Esc 关闭，删除需要明确确认。按钮保留键盘焦点提示，尊重 `prefers-reduced-motion`。

## 组件来源

使用 Lucian UX/UI Prompt 的 MIT 授权组件，保留了源码署名。表单、上传和分享交互均连接实际服务。

- [#403 Email sign-in form](https://lucianlabs.dev/uxui-prompt/#403) 用于访问码输入、显隐和错误反馈。
- [#032 Drag-and-drop upload](https://lucianlabs.dev/uxui-prompt/#032) 用于多文件选择和拖放。
- [#478 QR code share](https://lucianlabs.dev/uxui-prompt/#478) 在本机生成当前入口的二维码。
- [#219 Circular-reveal dark mode](https://lucianlabs.dev/uxui-prompt/#219) 使用浏览器原生视图过渡，降低动态效果时直接切换。
