# Changelog

User-facing changes in each released version of Filter History for Jira.

## 1.0.1 (unreleased)

- **Search filters** keeps every letter typed fast on a slow computer. Before, some could go missing.
- Documentation: the README links the Atlassian Marketplace listing and the demo video.
- Documentation: the README says history is kept with no time limit while the filter exists, that only the time is kept when an administrator deletes a deleted filter's history, and that the app keeps a list of the account IDs it stores for Atlassian's personal data report.
- Recreating a deleted filter with a long history on slow storage now finishes moving the history: each **Try again** continues where the last one stopped instead of starting over, and the daily cleanup finishes such a move the same way.
- When app storage is failing, recording a change, the daily cleanup and the weekly personal data report back off instead of retrying several times a second, and the weekly report stops for the week after three filters in a row fail.
- Documentation: the README says the app stores the latest 50 saves that changed nothing, keeps a deleted filter's name, owner and who deleted it for 90 days even when no change was recorded, keeps account IDs on its list after the records naming them are gone, and cuts each text it gives Rovo at 4,000 characters.
- Documentation: the README no longer has a Subscription section.
- When Jira refuses to recreate a filter and the app can't then check your filters (it needs access granted again, or Jira doesn't answer), the next **Recreate** runs at once instead of saying the filter is already being recreated, and still finds a filter an earlier unconfirmed recreate made.

## 1.0.0

- First release: a version history of each saved filter's name, description, JQL and owner, recorded from install, with who changed it and when.
- Compare a version with the one before it or with the filter now, and restore its name, description and JQL.
- Open a filter's history from **Apps → Filter History** or from the apps menu in Jira's search.
- A deleted filter's history stays with its last owner, who can recreate the filter from any version. Jira administrators can delete histories; a filter's history then shows who deleted it and when.
- Jira administrators see the history of every filter, including private and deleted ones, and restore only filters Jira lets them edit.
- A read-only Rovo agent answers what changed in a filter.
- Each week the app reports the account IDs it stores to Atlassian, and removes a closed account's ID from its history.
- A paid app, billed through Atlassian, with a free trial. Without an active subscription, histories can't be viewed, filters can't be restored or recreated and changes aren't recorded; nothing stored is lost. The weekly report, closed-account removal and 90-day cleanup continue.
