// The projects and files capabilities (design 02-tasks, 09-dashboard-projects): the projects' list, a task project's
// create, delete and base folder, and its files' tree, read and write. The list reads the store; the other handlers stay
// in src/ui/projects-api.ts and project-files.ts, and each run calls the one its hand-wired route calls
// (src/api/legacy.ts), through a dynamic import. A file save's largest body is the server's own (MAX_FILE_BODY), checked
// before the guards.
import { type Declared, declare } from "../registry.js";
import { type Answer, hasCommands, wiredPost } from "../legacy.js";
import { array, boolean, jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();
const fileRoute = (path: "PROJECT_FOLDER_PATH" | "PROJECT_TREE_PATH" | "PROJECT_FILE_READ_PATH" | "PROJECT_FILE_WRITE_PATH") =>
  wiredPost(hasCommands, async (d, i: Answer) => {
    const api = await import("../../ui/project-files.js");
    return api.PROJECT_FILE_ROUTES[api[path]]!.run(d, i);
  });

export const PROJECTS: readonly Declared[] = [
  declare({
    id: "projects.list", area: "projects", permission: "read", method: "GET", path: "/api/v1/projects",
    description: "The active task projects by slug, each with its slug and name; with archived true, the archived ones instead.",
    input: object({ archived: optional(boolean()) }), output: object({ projects: array(object({ slug: string(), name: string() })) }),
    run: async (c, i) => ({ projects: (await c.d.store.listProjects(i.archived ? "archived" : "active")).map(({ slug, name }) => ({ slug, name })) }),
  }),
  declare({
    id: "projects.create", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects",
    description: "Create a task project from a name under the caller's id (pj_ and 8 to 64 characters), so a retry answers the stored project. "
      + "400 for an id or a name the rules refuse; 409 naming the project that holds the name's slug; 503 with no commands actor.",
    input: object({ id: string(), name: string() }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: Answer) => (await import("../../ui/projects-api.js")).writeProject(d, i)),
  }),
  declare({
    id: "projects.delete", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects/delete",
    description: "Delete a task project by its slug, as `factory project delete`: its task links go with it, never a task. 400 for a value that is not a slug, 404 for an unknown project.",
    input: object({ project: string() }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: Answer) => (await import("../../ui/projects-api.js")).writeProjectDelete(d, i)),
  }),
  declare({
    id: "projects.folder", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects/folder",
    description: "Set a task project's base folder (project: its slug, folder: the path). 400 for an archived project or a folder the rules refuse, 404 for an unknown project.",
    input: object({ project: string(), folder: string() }), output: OUT,
    run: fileRoute("PROJECT_FOLDER_PATH"),
  }),
  declare({
    id: "projects.tree", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects/files/tree",
    description: "List one folder of a task project's base folder (project: its slug, path: the folder under it), folders first. 409 for a project with no base folder, 400 for a path outside it.",
    input: object({ project: string(), path: string() }), output: OUT,
    run: fileRoute("PROJECT_TREE_PATH"),
  }),
  declare({
    id: "projects.read-file", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects/files/read",
    description: "Read one text file of a task project's base folder (project: its slug, path: the file under it). 400 for a path outside the folder or a file that is not text, 409 for a project with no base folder.",
    input: object({ project: string(), path: string() }), output: OUT,
    run: fileRoute("PROJECT_FILE_READ_PATH"),
  }),
  declare({
    id: "projects.write-file", area: "projects", permission: "owner", method: "POST", path: "/api/v1/projects/files/write",
    description: "Save one text file of a task project's base folder (project: its slug, path: the file under it, text: its new content). 400 for a path outside the folder or a text over the limit, 409 for a project with no base folder.",
    input: object({ project: string(), path: string(), text: string() }), output: OUT,
    run: fileRoute("PROJECT_FILE_WRITE_PATH"),
  }),
];
