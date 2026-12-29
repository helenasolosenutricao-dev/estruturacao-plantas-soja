// Supabase Edge Function: gerenciar-usuario
// Só administradores (tabela membros, papel = 'admin') podem criar contas, definir senhas, mudar papéis e remover usuários.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

// Endereço do painel (o link de troca de senha volta para cá)
const SITE = Deno.env.get("SITE_URL") ?? "https://helenasolosenutricao-dev.github.io/estruturacao-plantas-soja/";
const esc = (t: string) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

// Envia o e-mail de boas-vindas pelo Resend (RESEND_API_KEY) ou por SMTP (SMTP_USER + SMTP_PASS, ex.: Gmail com senha de app)
async function enviarEmail(para: string, assunto: string, html: string, texto: string): Promise<string | null> {
  const remetente = Deno.env.get("EMAIL_FROM") ?? Deno.env.get("SMTP_USER") ?? "";
  const nomeRem = Deno.env.get("EMAIL_FROM_NAME") ?? "Grower · Estruturação de Plantas";
  const resend = Deno.env.get("RESEND_API_KEY");
  if (resend) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resend}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: `${nomeRem} <${remetente || "onboarding@resend.dev"}>`, to: [para], subject: assunto, html, text: texto }),
    });
    return r.ok ? null : "Resend: " + (await r.text()).slice(0, 200);
  }
  const user = Deno.env.get("SMTP_USER"), pass = Deno.env.get("SMTP_PASS");
  if (!user || !pass) return "envio de e-mail não configurado (faltam SMTP_USER e SMTP_PASS nos segredos da função)";
  const client = new SMTPClient({
    connection: { hostname: Deno.env.get("SMTP_HOST") ?? "smtp.gmail.com", port: Number(Deno.env.get("SMTP_PORT") ?? 465), tls: true, auth: { username: user, password: pass } },
  });
  try { await client.send({ from: `${nomeRem} <${remetente}>`, to: para, subject: assunto, content: texto, html }); return null; }
  catch (e) { return "SMTP: " + String((e as Error)?.message ?? e).slice(0, 200); }
  finally { try { await client.close(); } catch { /* já fechado */ } }
}


const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const env = (...names: string[]) => names.map((n) => Deno.env.get(n)).find((v) => v && !v.startsWith("{"));
    const anonKey = env("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY");
    const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY");
    if (!anonKey || !serviceKey) {
      const names = Object.keys(Deno.env.toObject()).filter((n) => n.startsWith("SUPABASE_"));
      return json({ erro: "Chaves do servidor não encontradas. Variáveis disponíveis: " + names.join(", ") }, 500);
    }
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const asUser = createClient(url, anonKey, {
      global: { headers: { Authorization: auth } },
      auth: { persistSession: false },
    });
    const { data: papel, error: pe } = await asUser.rpc("papel_atual");
    if (pe || papel !== "admin") return json({ erro: "Apenas administradores podem gerenciar usuários." }, 403);

    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { acao, email: raw, nome, papel: novo, senha } = await req.json();
    const email = String(raw ?? "").trim().toLowerCase();
    if (!email) return json({ erro: "Informe o e-mail." }, 400);

    const achar = async () => {
      for (let page = 1; page < 50; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) throw error;
        const u = data.users.find((x) => (x.email ?? "").toLowerCase() === email);
        if (u) return u;
        if (data.users.length < 1000) return null;
      }
      return null;
    };

    if (acao === "remover") {
      const { data: eu } = await asUser.auth.getUser(token);
      if ((eu?.user?.email ?? "").toLowerCase() === email) return json({ erro: "Você não pode remover a si mesma." }, 400);
      await admin.from("membros").delete().eq("email", email);
      const u = await achar();
      if (u) await admin.auth.admin.deleteUser(u.id);
      return json({ ok: true });
    }

    if (!["admin", "avaliador", "leitor"].includes(novo)) return json({ erro: "Papel inválido." }, 400);
    if (senha && String(senha).length < 6) return json({ erro: "A senha precisa ter pelo menos 6 caracteres." }, 400);

    let u = await achar();
    if (!u) {
      if (!senha) return json({ erro: "Defina uma senha para o novo usuário." }, 400);
      const { data, error } = await admin.auth.admin.createUser({ email, password: senha, email_confirm: true });
      if (error) return json({ erro: error.message }, 400);
      u = data.user;
    } else if (senha) {
      const { error } = await admin.auth.admin.updateUserById(u.id, { password: senha });
      if (error) return json({ erro: error.message }, 400);
    }
    const { error: me } = await admin.from("membros").upsert({ email, nome: nome || null, papel: novo });
    if (me) return json({ erro: me.message }, 400);

    // e-mail com conta, senha e link para a pessoa trocar a senha
    let email_enviado = false, aviso: string | null = null;
    if (senha) {
      let linkTroca = SITE + "#trocar-senha";
      const { data: lk } = await admin.auth.admin.generateLink({ type: "recovery", email, options: { redirectTo: SITE } });
      if (lk?.properties?.action_link) linkTroca = lk.properties.action_link;
      const papelTxt = ({ admin: "Administrador", avaliador: "Avaliador (vê e envia dados)", leitor: "Leitor (só visualiza)" } as Record<string, string>)[novo];
      const ola = nome ? `Olá, ${nome}!` : "Olá!";
      const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#16231a">
  <div style="background:#18432c;color:#fff;padding:20px 24px;border-radius:10px 10px 0 0"><div style="font-size:13px;opacity:.85">Grower · Projeto Estruturação de Plantas · Soja</div><div style="font-size:22px;font-weight:bold;margin-top:4px">Seu acesso ao painel</div></div>
  <div style="border:1px solid #dfe5df;border-top:0;padding:24px;border-radius:0 0 10px 10px">
    <p>${esc(ola)} Você foi cadastrado(a) no painel do projeto com o papel <b>${esc(papelTxt)}</b>.</p>
    <table style="background:#f3f6f3;border-radius:8px;padding:12px 16px;margin:16px 0;font-size:15px"><tr><td style="padding:4px 12px 4px 0">Endereço</td><td><a href="${SITE}">${SITE}</a></td></tr>
      <tr><td style="padding:4px 12px 4px 0">E-mail (login)</td><td><b>${esc(email)}</b></td></tr><tr><td style="padding:4px 12px 4px 0">Senha</td><td><b style="font-family:monospace;font-size:16px">${esc(String(senha))}</b></td></tr></table>
    <p>Recomendamos trocar essa senha por uma só sua:</p>
    <p style="text-align:center;margin:22px 0"><a href="${linkTroca}" style="background:#1e8a42;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;display:inline-block">Trocar minha senha</a></p>
    <p style="font-size:13px;color:#5b6b60">O botão vale por tempo limitado. Depois disso, entre com a senha acima e use o botão <b>Trocar senha</b> no topo do painel.</p>
  </div></div>`;
      const texto = `${ola}\n\nVocê foi cadastrado(a) no painel do projeto Estruturação de Plantas · Soja (Grower) com o papel ${papelTxt}.\n\nEndereço: ${SITE}\nE-mail (login): ${email}\nSenha: ${senha}\n\nPara trocar a senha: ${linkTroca}\n(o link vale por tempo limitado; depois disso, entre com a senha acima e use o botão "Trocar senha" no topo do painel).`;
      aviso = await enviarEmail(email, "Seu acesso ao painel Estruturação de Plantas · Soja", html, texto);
      email_enviado = !aviso;
    }
    return json({ ok: true, email_enviado, aviso });
  } catch (e) {
    return json({ erro: String((e as Error)?.message ?? e) }, 500);
  }
});
