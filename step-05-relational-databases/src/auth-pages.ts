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
  input,select,textarea,button{box-sizing:border-box;width:100%;padding:.75rem;border:1px solid #aab7ac;border-radius:7px;font:inherit}
  button{margin-top:1rem;background:#176b45;color:white;border:0;font-weight:700;cursor:pointer}
  button.secondary{background:#edf3ee;color:#173d2b} .error{color:#9c2525;min-height:1.5em}
  .hint{color:#45534a;font-size:.9rem;margin:.4rem 0}
  ul{padding-left:1.2rem} .company{margin:.6rem 0}
  pre{white-space:pre-wrap;word-break:break-all;background:#f2f4f1;padding:.75rem;border-radius:7px;font-size:.85rem}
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
    <button>Create account</button></form>
    <p class="hint">Or sign in with the account your company manages (SSO).</p>
    <form id="sso"><label for="sso-email">Work email</label><input id="sso-email" name="email" type="email" autocomplete="username" required>
    <button>Continue with your company</button></form>
    <p class="hint" id="note"></p>`;
  const script = sharedScript + `
    async function finishSignIn(){go(await call("oauth2/continue",{postLogin:true}))}
    document.querySelector("#signin").addEventListener("submit",async event=>{event.preventDefault();try{await call("sign-in/email",{email:event.target.email.value,password:event.target.password.value});await finishSignIn()}catch(error){fail(error)}});
    const signup=document.querySelector("#signup");document.querySelector("#show-signup").addEventListener("click",()=>{signup.hidden=!signup.hidden});
    signup.addEventListener("submit",async event=>{event.preventDefault();try{await call("sign-up/email",{name:event.target.name.value,email:event.target.email.value,password:event.target.password.value});await finishSignIn()}catch(error){fail(error)}});
    function ssoReturnTo(){const values=new URLSearchParams(location.search);values.set("sso","1");return location.pathname+"?"+values.toString()}
    document.querySelector("#sso").addEventListener("submit",async event=>{event.preventDefault();try{
      const response=await fetch("/api/auth/sign-in/sso",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({email:event.target.email.value,callbackURL:ssoReturnTo()})});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.message||data.error||"Company sign-in failed ("+response.status+")");
      if(typeof data.url!=="string")throw new Error("Your identity provider did not return a sign-in address.");
      location.assign(data.url);
    }catch(error){fail(error)}});
    if(params.has("sso")&&params.has("sig")){
      // Back from the identity provider holding a session: carry on where the
      // connector's sign-in left off.
      finishSignIn().catch(error=>fail(error));
    } else if(params.has("sso")) {
      document.querySelector("#note").textContent="Signed in with your company. Return to your AI app to finish connecting.";
    }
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
  const body = `<p>Choose the company whose sales data this connector may access.</p><div id="companies">Loading your companies…</div>`;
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

// Company admins register the company's own identity provider here. The
// company is taken from the signed-in session on the server; nothing on this
// page chooses it.
export function ssoPage(): Response {
  const body = `<p>Connect your company's identity provider, then your staff sign in with their company accounts.</p>
    <form id="provider">
      <label for="provider-id">Provider ID</label><input id="provider-id" name="providerId" placeholder="acme-okta" required>
      <label for="domain">Company email domain</label><input id="domain" name="domain" placeholder="acme.com" required>
      <label for="type">Protocol</label><select id="type" name="type"><option value="oidc">OpenID Connect (OIDC)</option><option value="saml">SAML 2.0</option></select>
      <div id="oidc-fields">
        <label for="issuer">Issuer URL</label><input id="issuer" name="issuer" type="url" placeholder="https://acme.okta.com" >
        <label for="client-id">Client ID</label><input id="client-id" name="clientId">
        <label for="client-secret">Client secret</label><input id="client-secret" name="clientSecret" type="password" autocomplete="off">
      </div>
      <div id="saml-fields" hidden>
        <label for="idp-entity-id">Identity provider entity ID</label><input id="idp-entity-id" name="idpEntityId" type="url">
        <label for="entry-point">Single sign-on URL</label><input id="entry-point" name="entryPoint" type="url">
        <label for="cert">Signing certificate</label><textarea id="cert" name="cert" rows="5"></textarea>
      </div>
      <button>Register provider</button>
    </form>
    <p class="hint" id="note"></p><pre id="result" hidden></pre>`;
  const script = sharedScript + `
    const form=document.querySelector("#provider");
    const oidcFields=document.querySelector("#oidc-fields"),samlFields=document.querySelector("#saml-fields");
    form.type.addEventListener("change",()=>{const oidc=form.type.value==="oidc";oidcFields.hidden=!oidc;samlFields.hidden=oidc});
    form.addEventListener("submit",async event=>{event.preventDefault();try{
      const common={type:form.type.value,providerId:form.providerId.value.trim(),domain:form.domain.value.trim()};
      const body=form.type.value==="oidc"
        ? {...common,issuer:form.issuer.value.trim(),clientId:form.clientId.value.trim(),clientSecret:form.clientSecret.value}
        : {...common,idpEntityId:form.idpEntityId.value.trim(),entryPoint:form.entryPoint.value.trim(),cert:form.cert.value};
      const response=await fetch("/sso/register",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.message||"Registration failed ("+response.status+")");
      const extra=data.redirectURI?("Callback URL to add at your identity provider:\\n"+data.redirectURI):(data.spEntityId?("Service provider entity ID to add at your identity provider:\\n"+data.spEntityId):"");
      document.querySelector("#result").textContent=(data.message||"Registered.")+(extra?"\\n\\n"+extra:"");document.querySelector("#result").hidden=false;
      document.querySelector("#note").textContent="Now ask your staff to use the sign-in page's company option.";
    }catch(error){fail(error)}});
  `;
  return html("Company sign-in (SSO)", body, script);
}
