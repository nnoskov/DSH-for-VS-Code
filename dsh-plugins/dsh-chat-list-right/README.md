# Chat list on the right

Moves DSH's navigation sidebar — brand, New Session, global entries, Workspaces, chats, and the Settings entry — to the right edge of the window. Text direction inside the columns stays left-to-right, so conversations and controls still read normally.

## Behavior

- The main conversation keeps the centre column; the navigation sidebar occupies the rightmost column.
- The optional right-hand document/tools panel mirrors to the leftmost column while open.
- Collapsing and expanding the chat list still works. On narrow windows the drawer opens from the right.
- Dragging the boundary between the conversation and the rightmost chat list resizes the chat list to the same 264–420px range as the original sidebar.
- Dragging the boundary between the leftmost tools panel and the conversation resizes that panel to the original 300px–70%-of-frame range.
- Both custom drag handles write through the layout store's own width actions, so the chosen widths survive page reloads and restarts.

The plugin contributes no model requests, credentials, or configuration.
