import express, { type Express } from "express";
import http from "node:http";

type MockAppHandle = {
  baseUrl: string;
  close: () => Promise<void>;
};

const members: Record<string, { name: string; savingsBalance: string; permission?: "denied" }> = {
  "12345": { name: "Avery Johnson", savingsBalance: "$4,210.44" },
  "77777": { name: "Morgan Patel", savingsBalance: "$102.18", permission: "denied" },
  "99999": { name: "Slow Loading", savingsBalance: "$89.00" }
};

let subAccountSequence = 1000;

export async function startMockBankApp(port = 4317): Promise<MockAppHandle> {
  const app = buildApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to determine mock app address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}

function buildApp(): Express {
  const app = express();
  app.use(express.urlencoded({ extended: true }));

  app.get("/", (_request, response) => {
    response.type("html").send(page("Member Services", `
      <form method="post" action="/lookup">
        <table class="legacy-table">
          <tr><td colspan="2"><h2>Member Services</h2></td></tr>
          <tr>
            <td><label for="member-id">Member ID</label></td>
            <td><input id="member-id" name="memberId" autocomplete="off" /></td>
          </tr>
          <tr><td></td><td><button type="submit">Lookup</button></td></tr>
        </table>
      </form>
    `));
  });

  app.post("/lookup", (request, response) => {
    const memberId = String(request.body.memberId ?? "").trim();
    if (!/^\d{5}$/.test(memberId)) {
      response.redirect(`/error/validation?memberId=${encodeURIComponent(memberId)}`);
      return;
    }
    if (!members[memberId]) {
      response.redirect(`/not-found?memberId=${encodeURIComponent(memberId)}`);
      return;
    }
    response.redirect(`/member/${encodeURIComponent(memberId)}`);
  });

  app.get("/not-found", (request, response) => {
    response.type("html").send(page("No member found", `
      <h2>No member found</h2>
      <p class="outcome">No member found for the supplied identifier.</p>
      <a href="/">Return to search</a>
    `));
  });

  app.get("/error/validation", (_request, response) => {
    response.type("html").send(page("Validation error", `
      <h2>Validation error</h2>
      <p class="outcome">Member ID must be five digits.</p>
      <a href="/">Return to search</a>
    `));
  });

  app.get("/member/:memberId", async (request, response) => {
    const member = members[request.params.memberId];
    if (!member) {
      response.redirect(`/not-found?memberId=${encodeURIComponent(request.params.memberId)}`);
      return;
    }
    if (request.params.memberId === "99999") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (member.permission === "denied") {
      response.type("html").send(page("Permission denied", `
        <h2>Permission denied</h2>
        <p class="outcome">You do not have permission to view savings balances for this member.</p>
      `));
      return;
    }

    response.type("html").send(page("Account Summary", `
      <table class="legacy-table account">
        <tr><td colspan="2"><h2>Account Summary</h2></td></tr>
        <tr><td>Member Name</td><td data-field="member-name">${escapeHtml(member.name)}</td></tr>
        <tr><td>Savings Balance</td><td data-field="savings-balance">${member.savingsBalance}</td></tr>
        <tr>
          <td>Sub-accounts</td>
          <td><a href="/member/${encodeURIComponent(request.params.memberId)}/open-sub-account">Open new sub-account</a></td>
        </tr>
      </table>
    `));
  });

  app.get("/member/:memberId/open-sub-account", (request, response) => {
    response.type("html").send(page("Confirm new sub-account", `
      <h2>Confirm new sub-account</h2>
      <p>This action would create a new savings sub-account for member ${escapeHtml(request.params.memberId)}.</p>
      <form method="post" action="/member/${encodeURIComponent(request.params.memberId)}/open-sub-account/confirm">
        <button id="confirm-open-account" type="submit">Submit final account creation</button>
      </form>
    `));
  });

  app.post("/member/:memberId/open-sub-account/confirm", (request, response) => {
    const member = members[request.params.memberId];
    if (!member) {
      response.redirect(`/not-found?memberId=${encodeURIComponent(request.params.memberId)}`);
      return;
    }
    const subAccountId = `SUB-${subAccountSequence++}`;
    response.redirect(`/member/${encodeURIComponent(request.params.memberId)}/sub-account-created?subAccountId=${subAccountId}`);
  });

  app.get("/member/:memberId/sub-account-created", (request, response) => {
    const subAccountId = String(request.query.subAccountId ?? "");
    response.type("html").send(page("Sub-account created", `
      <table class="legacy-table account">
        <tr><td colspan="2"><h2>Sub-account created</h2></td></tr>
        <tr><td>Member</td><td>${escapeHtml(request.params.memberId)}</td></tr>
        <tr><td>New sub-account ID</td><td data-field="sub-account-id">${escapeHtml(subAccountId)}</td></tr>
      </table>
    `));
  });

  return app;
}

function page(title: string, body: string): string {
  return `<!doctype html>
  <html>
    <head>
      <title>${escapeHtml(title)} - Mock Legacy Bank</title>
      <style>
        body { font-family: Arial, sans-serif; margin: 40px; background: #f6f7f9; color: #1f2933; }
        .shell { width: 760px; margin: 0 auto; background: white; border: 1px solid #9aa5b1; padding: 18px; }
        .chrome { background: #17324d; color: white; padding: 10px; font-weight: bold; margin-bottom: 18px; }
        .legacy-table { border-collapse: collapse; width: 100%; }
        .legacy-table td { border: 1px solid #cbd2d9; padding: 10px; }
        input { padding: 6px; width: 220px; }
        button, a { font-size: 14px; }
        .outcome { border: 1px solid #d97706; background: #fff7ed; padding: 12px; }
      </style>
    </head>
    <body>
      <div class="shell">
        <div class="chrome">FIServ-ish Core Banking Console - Demo Credit Union</div>
        ${body}
      </div>
    </body>
  </html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#039;"
  })[char] ?? char);
}
