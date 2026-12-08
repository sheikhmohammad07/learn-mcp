const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const styles = `
  body{font:16px system-ui,sans-serif;max-width:30rem;margin:4rem auto;padding:0 1rem;color:#17211b;background:#f7f8f5}
  main{background:white;border:1px solid #dce3dc;border-radius:12px;padding:2rem}
  h1{font-size:1.5rem;margin-top:0} p{line-height:1.5;color:#45534a}
  label{display:block;margin:.9rem 0 .3rem;font-weight:600}
  input,button{box-sizing:border-box;width:100%;padding:.75rem;border:1px solid #aab7ac;border-radius:7px;font:inherit}
  button{margin-top:1rem;background:#176b45;color:white;border:0;font-weight:700;cursor:pointer}
  button.secondary{background:#edf3ee;color:#173d2b} .error{color:#9c2525;min-height:1.5em}
  ul{padding-left:1.2rem} .company{margin:.6rem 0}
`;

function html(title: string, body: string, script: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Stockroom</title><style>${styles}</style><body><main><h1>${title}</h1>${body}<p class="error" id="error" role="alert"></p></main><script>${script}</script></body></html>`,
    { headers: pageHeaders },
  );
}

const sharedScript = `
  const params=new URLSearchParams(location.search);
  function signedQuery(){
    if(!params.has("sig"))return undefined;
    const names=new Set(params.getAll("ba_param"));
    const signed=new URLSearchParams();
    for(const [key,value] of params.entries())if(key==="sig"||key==="ba_param"||names.has(key))signed.append(key,value);
    return signed.toString();
  }
  async function call(path,body){
    const value={...body};const query=signedQuery();if(query)value.oauth_query=query;
    const response=await fetch("/api/auth/"+path,{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(value)});
    const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.message||data.error||"Request failed ("+response.status+")");return data;
  }
  function fail(error){document.querySelector("#error").textContent=error.message||String(error)}
  function go(data){if(data.url)location.assign(data.url);else if(data.redirectTo)location.assign(data.redirectTo);else location.reload()}
`;

export function signInPage(): Response {
  const body = `<p>Sign in to Stockroom to connect this MCP server.</p>
    <form id="signin"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
    <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
    <button>Sign in</button></form>
    <button class="secondary" id="show-signup" type="button">Create a Stockroom account</button>
    <form id="signup" hidden><label for="name">Your name</label><input id="name" name="name" autocomplete="name" required>
    <label for="new-email">Email</label><input id="new-email" name="email" type="email" autocomplete="email" required>
    <label for="new-password">Password</label><input id="new-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
    <button>Create account</button></form>`;
  const script = sharedScript + `
    async function finishSignIn(){go(await call("oauth2/continue",{postLogin:true}))}
    document.querySelector("#signin").addEventListener("submit",async event=>{event.preventDefault();try{await call("sign-in/email",{email:event.target.email.value,password:event.target.password.value});await finishSignIn()}catch(error){fail(error)}});
    const signup=document.querySelector("#signup");document.querySelector("#show-signup").addEventListener("click",()=>{signup.hidden=!signup.hidden});
    signup.addEventListener("submit",async event=>{event.preventDefault();try{await call("sign-up/email",{name:event.target.name.value,email:event.target.email.value,password:event.target.password.value});await finishSignIn()}catch(error){fail(error)}});
  `;
  return html("Sign in", body, script);
}

export function consentPage(): Response {
  const body = `<p>Review the client requesting access and approve the requested MCP permissions.</p>
    <p>Client: <strong id="client"></strong></p><p>Requested permissions: <strong id="scopes"></strong></p>
    <button id="approve">Approve and connect</button><button class="secondary" id="deny">Decline</button>`;
  const script = sharedScript + `
    document.querySelector("#client").textContent=params.get("client_id")||"OAuth client";
    document.querySelector("#scopes").textContent=(params.get("scope")||"MCP access").split(" ").join(", ");
    async function decide(accept){try{go(await call("oauth2/consent",{accept}))}catch(error){fail(error)}}
    document.querySelector("#approve").addEventListener("click",()=>decide(true));document.querySelector("#deny").addEventListener("click",()=>decide(false));
  `;
  return html("Connect Stockroom", body, script);
}

export function selectCompanyPage(): Response {
  const body = `<p>Choose the company whose notes this connector may access.</p><div id="companies">Loading your companies…</div>`;
  const script = sharedScript + `
    async function load(){try{const response=await fetch("/api/auth/organization/list",{credentials:"same-origin"});const items=await response.json();
      if(!response.ok)throw new Error(items.message||"Could not load companies");
      const root=document.querySelector("#companies");root.replaceChildren();
      if(!Array.isArray(items)||items.length===0)throw new Error("Your account has no company membership.");
      for(const item of items){const button=document.createElement("button");button.className="company";button.textContent=item.name;button.addEventListener("click",async()=>{try{await call("organization/set-active",{organizationId:item.id});go(await call("oauth2/continue",{postLogin:true}))}catch(error){fail(error)}});root.append(button)}
    }catch(error){fail(error)}}load();
  `;
  return html("Choose a company", body, script);
}
