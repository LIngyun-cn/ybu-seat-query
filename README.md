# 延边大学图书馆座位查询工具

面向延边大学图书馆超星学习通原生座位预约系统（`office.chaoxing.com`）的**只读**查询工具，用来解决原页面查询效率低的问题：

- **全馆/跨楼层按时段查全程空位**：选好开始/结束时间，一次性扫完匹配的阅览室，列出全程空闲座位并按覆盖的连续空闲时长排序。
- **最长连续空闲榜**：找出当天（或从某时刻起）连续空闲最久的座位。
- **30 分钟可视化时间轴**：一眼看清每个座位的已占/空闲时段。
- **官方选座页直达链接**：每个结果自动附带 `office.chaoxing.com/front/third/apps/seat/select?...` 直达链接，查到后一键跳原页面手动预约。

> 纯只读查询 + 跳转链接，不做自动抢座、不做验证码绕过。

## 推荐方式：全屏 Web 应用前端（油猴脚本 v0.7.0，免复制 Cookie、免命令行）

> **重要提示（为什么不能直接在网页版学习通里找入口？）**  
> 延边大学图书馆座位预约主要藏在**超星学习通 App 小程序**里，电脑/手机浏览器的 `i.chaoxing.com` 主页通常**找不到显眼入口**，直接访问选座页又容易因为未登录而报错或白屏。请务必按下方「装脚本 → 先登学习通网页版 → 自行获取 `fidEnc` 拼出入口链接」的顺序使用。  
> 为保护入口，本 README 不再公开可点击的一键直达链接与 `fidEnc` 明文，请按第 3 步自行提取并拼接使用。

直接使用 [ybu-seat-helper.user.js](ybu-seat-helper.user.js)，在已登录的超星座位页里直接渲染为**全屏独立前端**（零跨域、零后端、自动适配电脑与 iPhone Safari，支持深/浅色切换、随时可「切回原版」）：

1. **安装脚本管理器并一键安装脚本**
   - **电脑**：在 Chrome / Edge 装 **篡改猴（Tampermonkey）** 或 **脚本猫（ScriptCat）**；**iPhone**：在 App Store 装 **Stay**（或 Userscripts）并在 Safari 扩展里开启权限。
   - **推荐一键安装（支持自动检查更新）**：点击直链安装 [`ybu-seat-helper.user.js`](https://raw.githubusercontent.com/LIngyun-cn/ybu-seat-query/main/ybu-seat-helper.user.js)；也可以新建脚本，删除默认内容，手动粘贴 `ybu-seat-helper.user.js` 全部内容并保存。
2. **先登录超星学习通网页版**
   - 打开学习通网页版登录页：<https://passport2.chaoxing.com/login?newversion=true>
   - 电脑端用**手机学习通 App 扫码**最快；也支持手机号 + 密码或学校单位账号登录。
3. **自行获取 `fidEnc` 并拼出入口链接**
   - 座位预约小程序本身不提供分享按钮；可通过电脑浏览器登录学习通网页版（`i.chaoxing.com`），打开校内/图书馆相关的超星应用页面（或按 `F12` 在 **网络（Network）** 请求中搜索 `fidEnc` / `deptIdEnc`），从中提取 16 位 `fidEnc` 字符串。
   - 将 `<你的fidEnc>` 替换进以下模板，复制到已登录超星网页版的浏览器地址栏打开（打开后建议立刻收藏书签；iPhone Safari 可点「分享 → 添加到主屏幕」）：
     ```text
     https://office.chaoxing.com/front/third/apps/seat/index?fidEnc=<你的fidEnc>#app
     ```

### 常见打不开 / 登录排查
- **提示未登录 / 登录态过期 / 白屏**：直接点击页面报错条里的 **「去学习通登录 →」**，或重新打开上方 `passport2.chaoxing.com` 登录后再刷新直达页。
- **浏览器提示「请在学习通客户端中打开」**：在 Chrome / Edge 按 `F12` → 右上角 `⋮` → **更多工具** → **网络状况（Network conditions）** → 取消勾选 `Use browser default`（使用浏览器默认），将 User agent 改为带 `ChaoXingStudy` 的移动 UA 后刷新即可，例如：
  ```text
  Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ChaoXingStudy/ChaoXingStudy_3_6.3.5
  ```
- **07:45 开放前或暂时未登录**：可点击右上角 **「演示预览」** 体验完整热力图、矢量座位图与时间轴。

### 6 大界面视图
- **总览热力**：快捷时段预设（上午/下午/晚上/接下来 3h）、4 个 KPI 卡片、各阅览室空位率热力条、站内平面图灯箱与直达选座链接。
- **座位图选座（1:1 电影院式点图选座，已录入科技图书馆 11 区共 2,275 座）**：
  - `2F`：智慧学习空间 / 科技馆二楼自习室（`4906`，图内 1–216 + 底部补充区 217–256，含东/南/西/北方位）
  - `3F`：研习学习区 / 南区（4908，295 座，含办公区）、自主学习区 / 东区（4907，240 座）
  - `4F`：科技馆四楼南区（348 座，含指南针示意）、科技馆四楼东区（108 座，含图书区）
  - `5F`：科技馆五楼南区（264 座）、科技馆五楼东区（108 座）
  - `6F`：工业类图书阅览室南（184 座，含书架区/办公区/顶部入口）、工业类图书阅览室东（144 座，竖排 9 列 + 20 条书架）
  - `7F`：科技馆七楼座位图 / 图书区（126 座）、科技馆七楼南区（242 座）
  - 按 `roomId` 或 `(楼层, 座位数)` 自动匹配，按所选时段实时染色（深绿长时全程空 ≥6h / 浅绿全程空 / 琥珀部分空 / 红已满），支持缩放、搜座号高亮定位、只看全程空位、点击任意座位展开当天时间轴与「去选座」。
  - 其余未录矢量图的区域自动展示「原版平面图 + 实时变色编号矩阵」对照视图。
- **空位明细**：支持**时间轴卡片**和**紧凑座位网格**双视图切换（点击座位号展开当天时间轴明细），支持「仅全程空闲 / 全部座位 / 仅部分或已占」状态筛选、按座位号搜索（已修复失焦）、只看收藏、按最长连续空闲或座位号排序；当所选时段没有全程空座时会自动弹出最优换座推荐方案。
- **拼座规划（自动分段拼座）**：纯本地 30 分钟时间格动态规划算法，自动避开 `isReserve=0` 不可预约座，按「全程覆盖 → 换座次数最少 → 优先同阅览室 → 时长均衡且留重叠缓冲」生成 Top 5 差异化换座方案；支持自定义最多换座次数、单段最小时长与跨区范围，带彩色分段拼接时间轴、一键复制行程与分段直达选座链接。
- **最长空闲榜**：找出全天或「现在起」连续空闲最久的前 50 名。
- **收藏与自检**：管理常用座位、开关「默认全屏」、复制主屏幕直达链接与「清除本地缓存」；自动持久化筛选条件与当天扫描缓存（关闭重开或跨标签页切回无需重选重扫，顶部显示缓存时间）；已实测接入真实占座接口 `POST /data/apps/seat/getusedseatnums`（`data.seatReserves`）与房间属性接口 `GET /data/apps/seat/room/info`（自动排除后台停用/保留的 `isReserve=0` 不可预约座位，在全馆视图与 Python CLI 中独立标识为「不可预约」）。

> **今晚即可体验**：右上角切到 **「演示预览」** 即可用模拟占座数据体验全部热力图、时间轴与座位网格；点 **「切回原版」** 可随时恢复超星原页面。选座提交页（`/seat/select`）永远不会自动遮挡，只在右下角留一个「返回超级查座」悬浮按钮。

---

## 备选方式：Python 命令行脚本（适合进阶用户）

纯 Python 标准库实现，无需 `pip install`。

## 1. 先用演示模式试效果（无需 Cookie）

```powershell
git clone https://github.com/LIngyun-cn/ybu-seat-query.git
cd ybu-seat-query

python seat_query.py rooms --demo
python seat_query.py free --demo --from 09:00 --to 12:00 --limit 10 --show-timeline
python seat_query.py longest --demo --after 13:00 --top 10
python seat_query.py seat --demo --room-id 4906 --seats 001,005,012
```

如果终端字体导致方块对齐不佳，可加上 `--ascii`（使用 `.` 空闲、`#` 已占、`x` 暂停）。

## 2. 配置本地 Cookie（连接真实数据）

1. 将 `cookie.example.txt` 复制为 `cookie.txt`（已加入 `.gitignore`，不会提交）。
2. 先在 Chrome / Edge 登录超星网页版（<https://passport2.chaoxing.com/login?newversion=true>，`i.chaoxing.com` 主页通常找不到座位入口），再按上方第 3 步打开入口页：`https://office.chaoxing.com/front/third/apps/seat/index?fidEnc=<你的fidEnc>`
3. 按 `F12` → **网络（Network）** → **Fetch/XHR** → 刷新页面 → 点击任意 `office.chaoxing.com` 请求 → **标头（Headers）** → **请求标头（Request Headers）** → 复制 `Cookie` 整行值，粘贴进 `cookie.txt`。
4. 也可以不写文件，改用环境变量 `YBU_SEAT_COOKIE` 传入。

> **安全提醒**：不要把 `cookie.txt` 发给他人或提交到任何仓库。

## 3. 常用命令

```powershell
# 查看全馆 16 个阅览室列表、开放时段、开放预约时间与直达链接（今晚即可直接测）
python seat_query.py rooms

# 跨楼层查询 09:00-12:00 全程空闲座位，并显示时间轴
python seat_query.py free --from 09:00 --to 12:00 --limit 20 --show-timeline

# 按场馆/楼层筛选
python seat_query.py free --from 14:00 --to 17:30 --building 科技图书馆 --floor 3F

# 查看 13:00 起连续空闲最久的 15 个座位（至少 2 小时）
python seat_query.py longest --after 13:00 --min-hours 2 --top 15

# 查看指定座位全天时间轴
python seat_query.py seat --room-id 4906 --seats 034,035
```

## 4. 早上 07:45 开放后的核对步骤

延大图书馆配置为每日 `07:45` 开放当天预约。开放后运行一次探测命令（会自动脱敏敏感字段）：

```powershell
python seat_query.py probe --room-id 4906
```

- 如果正常识别出占用座位与时段，即可直接使用 `free` / `longest` / `seat` 查询真实数据。
- 如果提示存在未能识别的记录，把脱敏后的 JSON 样本发出来（或对照浏览器里选座页的 `Fetch/XHR` 请求）即可快速补齐字段适配。

## 5. 运行单元测试

```powershell
node tests/test_userscript.mjs
python -m unittest discover -s tests -v
```
