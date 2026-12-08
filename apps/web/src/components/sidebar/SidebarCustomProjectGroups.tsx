import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { LockIcon, LockOpenIcon } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { randomUUID } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalStorageValue, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { readLocalApi } from "../../localApi";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

const ProjectGroups = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    projects: Schema.Array(Schema.String),
    credential: Schema.NullOr(Schema.Union([Schema.Literal("system"), Schema.Array(Schema.Int)])),
  }),
);
type ProjectGroup = (typeof ProjectGroups.Type)[number];

const storageKey = "t3code:sidebar-custom-project-groups:v1";
const readGroups = () => readLocalStorageValue(storageKey, [], ProjectGroups);

async function registerDevice(name: string): Promise<number[]> {
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "T3 Code" },
      user: { id: crypto.getRandomValues(new Uint8Array(32)), name, displayName: name },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        residentKey: "discouraged",
        userVerification: "required",
      },
    },
  });
  if (
    !(credential instanceof PublicKeyCredential) ||
    credential.authenticatorAttachment !== "platform"
  ) {
    throw new Error("Platform authentication unavailable");
  }
  return Array.from(new Uint8Array(credential.rawId));
}

async function verifyDevice(credentialId: readonly number[]) {
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [
        { id: Uint8Array.from(credentialId), type: "public-key", transports: ["internal"] },
      ],
      userVerification: "required",
    },
  });
  if (
    !(credential instanceof PublicKeyCredential) ||
    credential.authenticatorAttachment !== "platform" ||
    !(credential.response instanceof AuthenticatorAssertionResponse) ||
    credential.rawId.byteLength !== credentialId.length ||
    !new Uint8Array(credential.rawId).every((byte, index) => byte === credentialId[index]) ||
    !(new Uint8Array(credential.response.authenticatorData)[32]! & 4)
  ) {
    throw new Error("Device verification failed");
  }
}

function ProjectIcon({ project }: { project: SidebarProjectSnapshot }) {
  return (
    <ProjectFavicon
      project={project}
      fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
      className="size-4 shrink-0"
    />
  );
}

export const ADD_PROJECT_GROUP_VALUE = "add-project-group";

export function useSidebarCustomProjectGroups(
  projects: readonly SidebarProjectSnapshot[],
  {
    idleMinutes,
    busyProjectKeys,
    activeProjectKey,
    activeThreadKey,
    lastUsedByProject,
  }: {
    idleMinutes: number;
    busyProjectKeys: ReadonlySet<string>;
    activeProjectKey: string | undefined;
    activeThreadKey: string | null;
    lastUsedByProject: ReadonlyMap<string, number>;
  },
) {
  const gt = useGT();
  const [groups, setGroups] = useState(readGroups);
  const [expanded, setExpanded] = useState<ReadonlyMap<string, number>>(() => new Map());
  const recentlyBusy = useRef(new Map<string, number | null>());
  const routeUse = useRef({
    thread: null as string | null,
    group: undefined as string | undefined,
  });
  const routeUseByGroup = useRef(new Map<string, number>());
  const [editor, setEditor] = useState<{ group: ProjectGroup; locked: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectByKey = new Map(projects.map((project) => [project.projectKey, project]));

  const activeGroupId = groups.find(
    (group) => activeProjectKey && group.projects.includes(activeProjectKey),
  )?.id;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the next idle deadline scheduled against the wall clock.
  useEffect(() => {
    const now = Date.now();
    const route = routeUse.current;
    const lastRouteUse = routeUseByGroup.current;
    if (route.thread !== activeThreadKey || route.group !== activeGroupId) {
      route.thread = activeThreadKey;
      route.group = activeGroupId;
      if (activeGroupId && activeThreadKey && expanded.has(activeGroupId)) {
        lastRouteUse.set(activeGroupId, now);
      }
    }
    for (const id of lastRouteUse.keys()) {
      if (!expanded.has(id)) lastRouteUse.delete(id);
    }
    const lastBusy = recentlyBusy.current;
    for (const id of lastBusy.keys()) {
      if (!expanded.has(id)) lastBusy.delete(id);
    }
    const deadlines = groups.flatMap((group) => {
      const lastOpened = expanded.get(group.id);
      if (lastOpened === undefined) return [];
      if (group.projects.some((key) => busyProjectKeys.has(key))) {
        lastBusy.set(group.id, null);
        return [];
      }
      if (lastBusy.get(group.id) === null) lastBusy.set(group.id, now);
      const lastUse = Math.max(
        lastOpened,
        lastBusy.get(group.id) ?? 0,
        lastRouteUse.get(group.id) ?? 0,
        ...group.projects.map((key) => lastUsedByProject.get(key) ?? 0),
      );
      return [{ id: group.id, at: lastUse + idleMinutes * 60_000 }];
    });
    if (deadlines.length === 0) return;
    const next = Math.min(...deadlines.map(({ at }) => at));
    const timer = window.setTimeout(
      () => {
        const now = Date.now();
        setExpanded((current) => {
          if (current !== expanded) return current;
          const updated = new Map(current);
          for (const { id, at } of deadlines) {
            if (at <= now) updated.delete(id);
          }
          return updated;
        });
      },
      Math.max(0, next - now),
    );
    return () => window.clearTimeout(timer);
  }, [
    activeGroupId,
    activeThreadKey,
    busyProjectKeys,
    expanded,
    groups,
    idleMinutes,
    lastUsedByProject,
  ]);

  function save(update: (current: readonly ProjectGroup[]) => readonly ProjectGroup[]) {
    const next = update(readGroups());
    setLocalStorageItem(storageKey, next, ProjectGroups);
    setGroups(next);
  }

  function collapse(id: string) {
    setExpanded((current) => new Map([...current].filter(([key]) => key !== id)));
  }

  async function toggle(group: ProjectGroup) {
    if (expanded.has(group.id)) {
      collapse(group.id);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      if (group.credential) {
        const authenticate = window.desktopBridge?.authenticateDevice;
        if (authenticate) {
          if (!(await authenticate(gt`Unlock this project group in T3 Code`))) {
            setError(gt`Device verification was canceled or unavailable.`);
            setBusy(false);
            return;
          }
        } else if (group.credential === "system") {
          setError(gt`Device verification was canceled or unavailable.`);
          setBusy(false);
          return;
        } else {
          await verifyDevice(group.credential);
        }
      }
      const now = Date.now();
      setExpanded((current) => new Map(current).set(group.id, now));
    } catch {
      setError(gt`Device verification was canceled or unavailable.`);
    }
    setBusy(false);
  }

  async function saveEditor() {
    if (!editor || busy) return;
    const name = editor.group.name.trim();
    if (!name) return;
    setError(null);
    setBusy(true);
    try {
      const credential = editor.locked
        ? window.desktopBridge?.authenticateDevice
          ? ("system" as const)
          : (editor.group.credential ?? (await registerDevice(name)))
        : null;
      const group = { ...editor.group, name, credential };
      save((current) => [
        ...current.map((entry) =>
          entry.id === group.id
            ? group
            : {
                ...entry,
                projects: entry.projects.filter((key) => !group.projects.includes(key)),
              },
        ),
        ...(current.some(({ id }) => id === group.id) ? [] : [group]),
      ]);
      collapse(group.id);
      setEditor(null);
    } catch {
      setError(
        gt`Could not save the group. Check that device verification is available if you enabled locking.`,
      );
    }
    setBusy(false);
  }

  function createGroup() {
    setError(null);
    setEditor({
      group: { id: randomUUID(), name: "", projects: [], credential: null },
      locked: false,
    });
  }

  const sections = groups.map((group) => {
    const open = expanded.has(group.id);
    const members = group.projects.flatMap((key) => {
      const project = projectByKey.get(key);
      return project ? [project] : [];
    });
    return {
      value: `custom-group:${group.id}`,
      label: group.name,
      projects: group.projects,
      open,
      touch: () => {
        const now = Date.now();
        setExpanded((current) =>
          current.has(group.id) ? new Map(current).set(group.id, now) : current,
        );
      },
      toggle: () => {
        if (!busy) void toggle(group);
      },
      edit:
        open || !group.credential
          ? () => {
              setError(null);
              setEditor({ group, locked: group.credential !== null });
            }
          : undefined,
      content: (
        <>
          <span aria-hidden className="h-px min-w-2 flex-1 bg-border" />
          {!open &&
            members.slice(0, 4).map((project) => (
              <span
                key={project.projectKey}
                aria-hidden
                data-slot="project-group-icon"
                className="flex shrink-0"
              >
                <ProjectIcon project={project} />
              </span>
            ))}
          <span className="truncate text-xs font-medium text-muted-foreground">{group.name}</span>
          <span aria-hidden className="h-px min-w-2 flex-1 bg-border" />
        </>
      ),
    };
  });

  return {
    sections,
    createGroup,
    error: editor ? null : error,
    dialog: (
      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setEditor(null);
        }}
      >
        {editor && (
          <DialogPopup>
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                void saveEditor();
              }}
            >
              <DialogHeader>
                <DialogTitle>{gt`Edit project group`}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="icon"
                      variant={editor.locked ? "secondary" : "ghost-muted"}
                      aria-label={gt`Require device verification to expand`}
                      aria-pressed={editor.locked}
                      title={gt`Require device verification to expand`}
                      disabled={busy}
                      onClick={() => setEditor({ ...editor, locked: !editor.locked })}
                    >
                      {editor.locked ? <LockIcon /> : <LockOpenIcon />}
                    </Button>
                    <Input
                      aria-label={gt`Group name`}
                      placeholder={gt`Group name`}
                      required
                      value={editor.group.name}
                      disabled={busy}
                      onChange={(event) =>
                        setEditor({
                          ...editor,
                          group: { ...editor.group, name: event.target.value },
                        })
                      }
                    />
                  </div>
                  {projects.map((project) => (
                    <label key={project.projectKey} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={editor.group.projects.includes(project.projectKey)}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setEditor({
                            ...editor,
                            group: {
                              ...editor.group,
                              projects: checked
                                ? [...editor.group.projects, project.projectKey]
                                : editor.group.projects.filter((key) => key !== project.projectKey),
                            },
                          })
                        }
                      />
                      <ProjectIcon project={project} />
                      <span>{project.displayName}</span>
                    </label>
                  ))}
                  {error && (
                    <p role="alert" className="text-sm text-muted-foreground">
                      {error}
                    </p>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                {groups.some(({ id }) => id === editor.group.id) && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      try {
                        save((current) => current.filter(({ id }) => id !== editor.group.id));
                        collapse(editor.group.id);
                        setEditor(null);
                      } catch {
                        setError(gt`Could not delete the project group.`);
                      }
                    }}
                  >{gt`Delete group`}</Button>
                )}
                <Button
                  type="submit"
                  disabled={busy || !editor.group.name.trim()}
                >{gt`Save`}</Button>
              </DialogFooter>
            </form>
          </DialogPopup>
        )}
      </Dialog>
    ),
  };
}

export function SidebarCustomProjectGroupDivider({
  section,
}: {
  section: ReturnType<typeof useSidebarCustomProjectGroups>["sections"][number];
}) {
  const gt = useGT();
  const handleContextMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!section.edit) return;
    const api = readLocalApi();
    if (!api) return;
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [{ id: "edit", label: gt`Edit project group` }],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        ),
      );
      if (clicked._tag === "Failure" || clicked.value !== "edit") return;
      section.edit?.();
    })();
  };

  return (
    <li className="group/project-divider flex list-none items-center px-(--sidebar-row-content-inset)">
      <button
        type="button"
        aria-label={section.label}
        aria-expanded={section.open}
        data-sidebar-row={section.value}
        onClick={section.toggle}
        onContextMenu={handleContextMenu}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-(--control-radius) outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {section.content}
      </button>
    </li>
  );
}
