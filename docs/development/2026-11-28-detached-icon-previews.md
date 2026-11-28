# 未挂载图标预览修复 / Detached icon previews

日期 / Date: 2026-11-28 (Asia/Shanghai).

- 调用链：AstroScope iconPicker → iconizeBridge → Iconize `setIconForNode` → 按需解析器。同步路径可以填充未挂载节点，异步路径却因 `isConnected` 丢弃结果，导致离屏构建后再挂载的预览为空。
- Fix: allow asynchronous rendering into detached nodes, matching the synchronous API. Keep request identity and icon attribute checks so replaced or explicitly cleared requests cannot paint stale results. No new classes, dependencies, timers, or DOM injection.
- 新增回归：解析先于容器挂载完成时仍显示 SVG；清除节点身份后不恢复过期预览。旧实现前一项失败，修复后相关 65 项测试通过。
- Validation: DOM, resolver, ZIP source and desktop range-reader suites passed (65 tests); TypeScript, production-source ESLint and production build passed. The test file retains three pre-existing `no-explicit-any` warnings; ESLint also reports the existing `.eslintignore` deprecation.
- 按用户要求仅快速检测、提交和本地部署，不发版。未进行独立 Obsidian 运行期或移动端真机验收；不能据此断言其他原因引起的缺图均已解决。重载 Iconize 后生效。
- No version bump or release. Existing unrelated workspace changes are retained and excluded from this fix's commit.
