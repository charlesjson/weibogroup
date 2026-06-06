# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [2026-06-06]

### Added

- **Admin dashboard overview.** The admin page now opens with a stats bar
  summarizing tracked groups, total messages, member records, and scraped users,
  giving an at-a-glance picture of ingestion across all accounts.
- **User database view.** A dedicated "用户数据库" tab lists every Weibo user
  captured from `from_user` metadata, with profile details surfaced from the
  `users` table.
- **Account cards with group drill-down.** Logged-in Weibo accounts are rendered
  as cards. Each card shows the account's groups together with their
  message-scraping status (开始抓取 / 停止抓取), and a 查看成员 action expands the
  group inline to page through every member captured in that group, opening a
  profile modal on click.

### Fixed

- Resolved errors in the user database view that prevented user records from
  loading correctly.

### Changed

- Reorganized the admin page into tabbed sections (账号管理 / 用户数据库) so account
  management and the user database are accessible from a single dashboard.
