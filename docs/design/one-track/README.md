# Dashboard redesign: one track

Mock-ups for the new board and item page of [#1156](https://github.com/Abaniumbay/conveyor/issues/1156). Nothing here is built yet. [The dashboard documentation](../../dashboard.md) describes the dashboard as it is today.

**Where an image and the issue differ, the issue is right.** The images show example content, and they leave out or simplify a few things:

- They have fixed stages and no Backlog station. The real stations are Backlog, every configured stage, and Done.
- They do not show the "Parents" row, the notices, the station panel or the Setup menu.
- The headlines of messages in Story are examples. The real row shows the first line of the message.
- "The Operator says" stands for the recorded reason with its certainty. The line that says who has to act is missing.
- On the phone, two stage names are shortened by hand. The real names come from the configuration.
- Agent names on questions and log rows are examples. Issue #1156 says which names the data has.

## Board

Light, on a normal day:

![The board: state counts, three orange cards above the track, and blue cards and chips below it](board-light.png)

Dark:

![The same board in the dark theme](board-dark.png)

A crowded day, with 8 items that need the owner and 8 that are worked on:

![The crowded board in the light theme, with a pager on the card for Review](board-busy-light.png)

![The crowded board in the dark theme](board-busy-dark.png)

## Item page

Stopped, with the Story tab open:

![A stopped item: its track with three returns, the orange card with the options, Story and Criteria](item-stopped-light.png)

Worked on:

![An item that is worked on: the blue card with the agent and the todos](item-working-dark.png)

Waiting for CI:

![An item that waits for CI: how long it waits, the next check and when it gives up](item-waiting-dark.png)

Approval of protected files:

![An item that waits for approval of a protected file](item-approval-light.png)

A question:

![An item with a question, two options and a field for an own answer](item-question-light.png)

A parent with its parts:

![A parent item with five parts and the stage of each](item-parent-light.png)

Findings tab:

![The Findings tab with one open finding](item-findings-light.png)

Logs tab:

![The Logs tab with one opened run and a run that was lost](item-logs-dark.png)

## Phone

| Board, Needs you | Board, Blocked | Item that is worked on |
| --- | --- | --- |
| ![The phone board with the track in rows and the list of items that need the owner](board-phone-needs-you.png) | ![The phone board with the list of blocked items](board-phone-blocked-dark.png) | ![The phone item page with closed sections](item-phone-working-dark.png) |

A stopped item, shown at its full length:

![The phone item page of a stopped item with Story and Criteria open](item-phone-stopped.png)
