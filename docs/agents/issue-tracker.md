# GitHub Issues 工作流程

需求與任務使用 GitHub Issues，於工作區執行 `gh`。票單與提交訊息用繁體中文，識別字與標籤保留原文。

**PRs as a request surface: no.** 外部 PR 不納入需求分流；標籤定義見[分流標籤](triage-labels.md)。

## 常用指令

多行內容先寫 UTF-8 暫存檔再以 `--body-file` 送出：

```bash
gh issue list --state open --json number,title,labels,assignees
gh issue view <n> --comments
gh issue create --title "需求標題" --body-file <檔案>
gh issue comment <n> --body-file <檔案>
gh issue edit <n> --remove-label needs-triage --add-label ready-for-agent
gh issue close <n>
```

## Wayfinder

- **Map**：標 `wayfinder:map`，維護 `Notes`、`Decisions-so-far`、`Fog`。
- **子票**：連結 GitHub sub-issue，標 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`（無 sub-issue 時於子票首行寫 `Part of #<map>`）。
- **阻塞**：查詢前置票數字 ID 並設為 blocker（無原生 dependency 時於首行寫 `Blocked by: #<n>`）：

```bash
gh api repos/<owner>/<repo>/issues/<blocker-number> --jq .id
gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-database-id>
```

領票先找首張開啟、無 blocker 且無 assignee 的子票，執行 `gh issue edit <n> --add-assignee "@me"`；完成後留言附證據、關票並更新 map 的 `Decisions-so-far`。
