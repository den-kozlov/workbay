export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Workbay</title>
<style>
  body { font: 14px system-ui, sans-serif; margin: 2rem; }
  .ticket { display: flex; gap: .75rem; padding: .25rem 0; }
  .id { color: #666; min-width: 3rem; }
  .stage { font-size: 12px; padding: 0 .4rem; border-radius: 4px; background: #eee; }
  .error { color: #b00; }
</style>
</head>
<body>
<h1>Workbay</h1>
<main id="projects"><p>Loading…</p></main>
<script>
const root = document.getElementById("projects");

function text(tag, className, value) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}

async function render() {
  const projects = await (await fetch("/api/projects")).json();
  root.replaceChildren();
  if (projects.length === 0) root.append(text("p", "", "No projects. Run: workbay project add <path>"));
  for (const project of projects) {
    const section = document.createElement("section");
    section.dataset.project = project.name;
    section.append(text("h2", "project", project.name));
    if (project.configError) section.append(text("p", "error config-error", "Config broken, running last good version: " + project.configError));
    if (project.error) section.append(text("p", "error", project.error));
    for (const ticket of project.tickets) {
      const row = document.createElement("div");
      row.className = "ticket";
      row.append(text("span", "id", "#" + ticket.id), text("span", "title", ticket.title), text("span", "stage", ticket.stage));
      section.append(row);
    }
    root.append(section);
  }
}

function listen() {
  const socket = new WebSocket("ws://" + location.host + "/api/events");
  socket.onmessage = render;
  socket.onclose = () => setTimeout(listen, 1000);
}

render();
listen();
</script>
</body>
</html>
`;
