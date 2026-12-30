import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { fetchFromBackend } from "../backend-helper";
import { hashPassword, invalidateUserSessions, requireAuth, type SessionUser } from "../auth-session";
import { getPermissionsForRole } from "../roles/roles-store";

function canAssignRole(caller: SessionUser, targetRoleId: string, targetRoleName?: string): boolean {
  if (caller.roleId === "super_admin") return true;
  if (targetRoleId === "super_admin") return false;
  const targetPerms = getPermissionsForRole(targetRoleId, targetRoleName || "");
  return targetPerms.every((p) => caller.permissions.includes(p));
}

function isProtectedAdmin(user: Partial<MemberItem> | undefined, id: string | number): boolean {
  return (
    String(id) === "1" ||
    user?.username?.toLowerCase() === "admin" ||
    user?.roleId === "super_admin"
  );
}
import {
  UserItem as MemberItem,
  getMemoryUsers as getMemoryMembers,
  setMemoryUsers as setMemoryMembers,
} from "../users/users-store";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export type { MemberItem };

export async function GET(request: NextRequest) {
  const { errorResponse } = await requireAuth(request, "members:view");
  if (errorResponse) return errorResponse;

  let memoryMembers = getMemoryMembers();

  try {
    const backendRes = await fetchFromBackend("/members", { cache: "no-store" }, 10000);
    if (backendRes && backendRes.ok) {
      const backendData = await backendRes.json();
      if (Array.isArray(backendData)) {
        const localMap = new Map<string, MemberItem>();
        for (const member of memoryMembers) {
          const key = String(member.id) || (member.username || "").toLowerCase() || (member.email || "").toLowerCase();
          if (key) localMap.set(key, member);
        }

        for (const bMember of backendData) {
          const key = String(bMember.id) || (bMember.username || "").toLowerCase() || (bMember.email || "").toLowerCase();
          if (key) {
            const existing = localMap.get(key);
            if (existing) {
              localMap.set(key, {
                ...bMember,
                ...existing,
                id: bMember.id || existing.id,
                name: bMember.name || existing.name,
                email: bMember.email || existing.email,
                username: (bMember.username || existing.username || "").toLowerCase().replace(/^@/, ""),
                roleId: bMember.role_id || bMember.roleId || existing.roleId || "viewer",
                roleName: bMember.role_name || bMember.roleName || existing.roleName || "Viewer",
                status: bMember.status || existing.status || "Active",
                password: existing.password,
              });
            } else {
              localMap.set(key, {
                id: bMember.id || Date.now(),
                name: bMember.name || bMember.username || "Backend Member",
                username: (bMember.username || bMember.name || (bMember.email ? bMember.email.split("@")[0] : `member_${bMember.id}`)).toLowerCase().replace(/^@/, ""),
                email: bMember.email || "",
                roleId: bMember.role_id || bMember.roleId || "viewer",
                roleName: bMember.role_name || bMember.roleName || "Viewer",
                status: bMember.status || "Active",
                lastLogin: bMember.last_login || bMember.lastLogin || "Unknown",
                createdAt: bMember.created_at || bMember.createdAt || new Date().toISOString(),
              });
            }
          }
        }

        memoryMembers = Array.from(localMap.values());
        setMemoryMembers(memoryMembers);
      }
    }
  } catch {}

  const sanitized = memoryMembers.map(({ password, ...rest }) => rest);
  return NextResponse.json(sanitized);
}

export async function POST(request: NextRequest) {
  const { user: caller, errorResponse } = await requireAuth(request, "members:manage");
  if (errorResponse) return errorResponse;

  try {
    const body = await request.json();
    const { name, username, email, password, roleId, roleName, status } = body;

    if (!name || !username || !password) {
      return NextResponse.json({ error: "Name, username, and password are required." }, { status: 400 });
    }

    const requestedRoleId = roleId || "viewer";
    const requestedRoleName = roleName || "Viewer";
    if (!canAssignRole(caller, requestedRoleId, requestedRoleName)) {
      return NextResponse.json({ error: "Forbidden: cannot assign a role with privileges you do not hold." }, { status: 403 });
    }

    let memoryMembers = getMemoryMembers();
    const cleanUsername = username.trim().toLowerCase().replace(/^@/, "");

    const exists = memoryMembers.some(
      (m) => m.username && m.username.toLowerCase().replace(/^@/, "") === cleanUsername
    );

    if (exists) {
      return NextResponse.json({ error: `Username "@${cleanUsername}" is already taken.` }, { status: 400 });
    }

    const newMember: MemberItem = {
      id: Date.now(),
      name: name.trim(),
      username: cleanUsername,
      email: (email || "").trim(),
      password: hashPassword(password.trim()),
      roleId: requestedRoleId,
      roleName: requestedRoleName,
      status: status || "Active",
      lastLogin: "Never",
      createdAt: new Date().toISOString(),
    };

    memoryMembers.push(newMember);
    setMemoryMembers(memoryMembers);

    // Sync to Laravel Backend if online (send raw password on creation, not local hash)
    fetchFromBackend("/members", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...newMember, password: password.trim() }),
    }).catch(() => null);

    const { password: _, ...result } = newMember;
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: "Failed to create user." }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  const { user: caller, errorResponse } = await requireAuth(request, "members:manage");
  if (errorResponse) return errorResponse;

  try {
    const body = await request.json();
    const { id, name, username, email, password, roleId, roleName, status, lastLogin } = body;

    if (!id) {
      return NextResponse.json({ error: "User ID is required." }, { status: 400 });
    }

    if (roleId !== undefined && !canAssignRole(caller, roleId, roleName)) {
      return NextResponse.json({ error: "Forbidden: cannot assign a role with privileges you do not hold." }, { status: 403 });
    }

    let memoryMembers = getMemoryMembers();

    let index = memoryMembers.findIndex((m) => String(m.id) === String(id));
    if (index === -1) {
      try {
        const backendRes = await fetchFromBackend("/members", { cache: "no-store" }, 3000);
        if (backendRes && backendRes.ok) {
          const backendData = await backendRes.json();
          if (Array.isArray(backendData) && backendData.length > 0) {
            const mapped = backendData.map((u: any) => ({
              id: u.id,
              name: u.name || u.username || "User",
              username: (u.username || u.name || "").toLowerCase().replace(/^@/, ""),
              email: u.email || "",
              roleId: u.role_id || u.roleId || "viewer",
              roleName: u.role_name || u.roleName || "Viewer",
              status: u.status || "Active",
              lastLogin: u.last_login || u.lastLogin || "Never",
              createdAt: u.created_at || u.createdAt || new Date().toISOString(),
            }));
            const combinedMap = new Map<string, MemberItem>();
            for (const item of mapped) combinedMap.set(String(item.id), item);
            for (const item of memoryMembers) combinedMap.set(String(item.id), item);
            memoryMembers = Array.from(combinedMap.values());
            setMemoryMembers(memoryMembers);
            index = memoryMembers.findIndex((m) => String(m.id) === String(id));
          }
        }
      } catch {}
    }

    if (index === -1) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    const existing = memoryMembers[index];
    if (caller.roleId !== "super_admin" && isProtectedAdmin(existing, id)) {
      return NextResponse.json({ error: "Forbidden: only a Super Admin can modify a Super Admin account." }, { status: 403 });
    }

    if (username && username.trim().toLowerCase().replace(/^@/, "") !== existing.username.toLowerCase().replace(/^@/, "")) {
      const cleanU = username.trim().toLowerCase().replace(/^@/, "");
      const conflict = memoryMembers.some((m) => String(m.id) !== String(id) && m.username.toLowerCase().replace(/^@/, "") === cleanU);
      if (conflict) {
        return NextResponse.json({ error: `Username "@${cleanU}" is already taken.` }, { status: 400 });
      }
    }

    const updatedMember: MemberItem = {
      ...existing,
      name: name !== undefined ? name.trim() : existing.name,
      username: username !== undefined ? username.trim().toLowerCase().replace(/^@/, "") : existing.username,
      email: email !== undefined ? email.trim() : existing.email,
      roleId: roleId !== undefined ? roleId : existing.roleId,
      roleName: roleName !== undefined ? roleName : existing.roleName,
      status: status !== undefined ? status : existing.status,
      lastLogin: lastLogin !== undefined ? lastLogin : existing.lastLogin,
    };

    if (password && password.trim()) {
      updatedMember.password = hashPassword(password.trim());
    }

    memoryMembers[index] = updatedMember;
    setMemoryMembers(memoryMembers);
    invalidateUserSessions(id);

    // Sync to Laravel Backend if online without leaking local password hash
    const { password: _localHash, ...syncPayload } = updatedMember;
    fetchFromBackend(`/members/${encodeURIComponent(String(id))}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        password && password.trim()
          ? { ...syncPayload, password: password.trim() }
          : syncPayload
      ),
    }).catch(() => null);

    const { password: _, ...result } = updatedMember;
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: "Failed to update user." }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const { errorResponse } = await requireAuth(request, "members:manage");
  if (errorResponse) return errorResponse;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "User ID is required." }, { status: 400 });
    }

    let memoryMembers = getMemoryMembers();

    let targetUser = memoryMembers.find((m) => String(m.id) === String(id));
    if (!targetUser) {
      try {
        const backendRes = await fetchFromBackend("/members", { cache: "no-store" }, 3000);
        if (backendRes && backendRes.ok) {
          const backendData = await backendRes.json();
          if (Array.isArray(backendData)) {
            const mapped = backendData.map((u: any) => ({
              id: u.id,
              name: u.name || u.username || "User",
              username: (u.username || u.name || "").toLowerCase().replace(/^@/, ""),
              email: u.email || "",
              roleId: u.role_id || u.roleId || "viewer",
              roleName: u.role_name || u.roleName || "Viewer",
              status: u.status || "Active",
              lastLogin: u.last_login || u.lastLogin || "Never",
              createdAt: u.created_at || u.createdAt || new Date().toISOString(),
            }));
            setMemoryMembers(mapped);
            memoryMembers = mapped;
            targetUser = memoryMembers.find((m) => String(m.id) === String(id));
          }
        }
      } catch {}
    }

    if (String(id) === "1" || (targetUser && (targetUser.username === "admin" || targetUser.roleId === "super_admin"))) {
      return NextResponse.json({ error: "The default Super Admin account cannot be deleted." }, { status: 403 });
    }

    memoryMembers = memoryMembers.filter((m) => String(m.id) !== String(id));
    setMemoryMembers(memoryMembers);
    invalidateUserSessions(id);

    // Sync deletion to Laravel Backend if online
    fetchFromBackend(`/members/${encodeURIComponent(String(id))}`, {
      method: "DELETE",
    }).catch(() => null);

    return NextResponse.json({ success: true, id });
  } catch (err) {
    return NextResponse.json({ error: "Failed to delete user." }, { status: 500 });
  }
}
