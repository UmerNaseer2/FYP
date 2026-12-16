# Architecture diagram

Schema Studio drawn on five A3 pages, from version 2.1.1 (commit `df5bee2`).

| File | What it is |
|---|---|
| [`Schema-Studio-Architecture.drawio`](Schema-Studio-Architecture.drawio) | The editable source, all five pages in one file. Open it at [app.diagrams.net](https://app.diagrams.net) or in the draw.io desktop app. |
| [`Schema-Studio-Architecture.pdf`](Schema-Studio-Architecture.pdf) | All five pages, A3 landscape, to read or print. |
| `Schema-Studio-Architecture-1-overview.png` and the other four | One picture per page, shown below. |

| Page | What it shows |
|---|---|
| 1. System overview | Who uses it, what runs where, and what it talks to. |
| 2. Inside the app | One request from start to finish, the screens, the code modules, and who may do what. |
| 3. Key flows | Compare, deploy, approvals and drift, step by step. |
| 4. Data model | The app's 28 tables and how they link, plus the ledger in each target database. |
| 5. Deployment and delivery | How it runs on the client's machine, how it is built and checked, and how it is set up. |

The boxes name the files, tables and settings behind them, so a detail can be
traced back to the code. The pages follow the same rule as the other
documents: where a page and the code disagree, the code is right, and the page
is fixed in the same change (see [`../README.md`](../README.md)).

## Changing it

1. Open `Schema-Studio-Architecture.drawio` in draw.io and edit the page.
2. Export the PDF again: **File > Export as > PDF**, with all pages.
3. Export each page you changed as a PNG at 200% zoom, under its old name.
4. Keep the file names, so the links here and in the other documents still work.

## 1. System overview

![Page 1, System overview](Schema-Studio-Architecture-1-overview.png)

## 2. Inside the app

![Page 2, Inside the app](Schema-Studio-Architecture-2-inside-the-app.png)

## 3. Key flows

![Page 3, Key flows](Schema-Studio-Architecture-3-key-flows.png)

## 4. Data model

![Page 4, Data model](Schema-Studio-Architecture-4-data-model.png)

## 5. Deployment and delivery

![Page 5, Deployment and delivery](Schema-Studio-Architecture-5-deployment.png)
