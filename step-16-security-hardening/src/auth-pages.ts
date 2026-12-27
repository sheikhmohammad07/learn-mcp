const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const styles = `
  body{font:16px/1.5 system-ui,sans-serif;max-width:38rem;margin:clamp(1.5rem,8vh,5rem) auto;padding:0 1rem;color:#17211b;background:#f7f8f5}
  main{background:white;border:1px solid #dce3dc;border-radius:16px;padding:clamp(1.25rem,5vw,2.25rem);box-shadow:0 10px 35px #17211b0d}
  h1{font-size:1.6rem;line-height:1.2;margin-top:0}h2{font-size:1.1rem;margin:1.5rem 0 .4rem}p{line-height:1.5;color:#45534a}
  label{display:block;margin:.9rem 0 .3rem;font-weight:600}
  input,select,textarea,button{box-sizing:border-box;width:100%;padding:.75rem;border:1px solid #aab7ac;border-radius:7px;font:inherit}
  button{margin-top:1rem;background:#176b45;color:white;border:0;font-weight:700;cursor:pointer}
  button:hover{background:#125739}button:focus-visible,input:focus-visible{outline:3px solid #4b91d1;outline-offset:2px}
  button:disabled{opacity:.65;cursor:wait}
  button.secondary{background:#edf3ee;color:#173d2b;border:1px solid #cbd9ce}button.secondary:hover{background:#e2ece4}
  .error{color:#9c2525;min-height:1.5em}.hint{color:#45534a;font-size:.9rem;margin:.4rem 0}
  .company-list{display:grid;gap:.65rem;margin:1rem 0}.company{margin:0;text-align:left;background:#fff;color:#173d2b;border:1px solid #cbd9ce}
  .company:hover{background:#f1f7f2;border-color:#176b45}.company-id{display:block;margin-top:.2rem;color:#59675e;font-size:.82rem;font-weight:400}
  .status{padding:1rem;background:#f1f7f2;border-radius:8px;overflow-wrap:anywhere}.status code{font-size:.85rem}
  [hidden]{display:none!important}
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
    async function finishSignIn(){const returnTo=params.get("returnTo");if(returnTo&&returnTo.startsWith("/")&&!returnTo.startsWith("//")){location.assign(returnTo);return}go(await call("oauth2/continue",{postLogin:true}))}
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

export function acceptInvitationPage(): Response {
  const body = `<p>Sign in with the invited account to accept this company invitation. The email must be verified and match the invitation.</p>
    <p id="identity" class="hint" aria-live="polite">Checking your sign-in…</p>
    <button id="accept" hidden>Accept invitation</button>`;
  const script = sharedScript + `
    const invitationId=params.get("invitationId");
    const accept=document.querySelector("#accept");
    async function load(){
      if(!invitationId){fail(new Error("This invitation link is missing its invitation ID."));return}
      try{
        const response=await fetch("/api/auth/get-session",{credentials:"same-origin"});
        const session=await response.json().catch(()=>null);
        if(!response.ok||!session||!session.user){
          const returnTo=location.pathname+location.search;
          document.querySelector("#identity").textContent="Sign in to the invited account to continue.";
          const link=document.createElement("a");link.href="/sign-in?returnTo="+encodeURIComponent(returnTo);link.textContent="Sign in";document.querySelector("#identity").append(" ",link);return;
        }
        if(!session.user.emailVerified){document.querySelector("#identity").textContent="This account's email is not verified. Verify it, then return to this invitation.";return}
        document.querySelector("#identity").textContent="Signed in as "+session.user.email+". Accepting will add this account as a member.";
        accept.hidden=false;
      }catch(error){fail(error)}
    }
    accept.addEventListener("click",async()=>{accept.disabled=true;try{
      const result=await call("organization/accept-invitation",{invitationId});
      document.querySelector("#identity").textContent="Invitation accepted. Reconnect your MCP client and choose this company to work there.";accept.hidden=true;
    }catch(error){accept.disabled=false;fail(error)}});
    load();
  `;
  return html("Accept company invitation", body, script);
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
  const body = `<p>Choose the company this MCP connection should use. You can only access sales data for a company where you are a member.</p>
    <div id="companies" class="company-list" aria-live="polite">Loading your companies…</div>
    <button class="secondary" id="show-create" type="button" hidden>Create another company</button>
    <form id="create-company" hidden><h2>Create a company</h2>
      <label for="company-name">Company name</label><input id="company-name" name="name" maxlength="120" autocomplete="organization" required>
      <button id="company-submit">Create company</button>
    </form>
    <section class="status" id="company-result" role="status" aria-live="polite" hidden>
      <p>Company created. Company ID:</p><p><code id="company-id"></code></p>
      <p>This company starts with no sales data. For this bootcamp, copy the ID and run the local demo seed command below. Never seed demo rows into a real client's database.</p>
      <p><code id="seed-command"></code></p>
    </section>
    <button class="secondary" id="retry" type="button" hidden>Try loading companies again</button>
    <button id="continue" hidden>Continue to Claude or ChatGPT</button>`;
  const script = sharedScript + `
    const form=document.querySelector("#create-company");
    const createButton=document.querySelector("#show-create");
    const companyList=document.querySelector("#companies");
    async function continueWithCompany(companyId){
      const buttons=[...companyList.querySelectorAll("button")];buttons.forEach(button=>button.disabled=true);
      try{await call("organization/set-active",{organizationId:companyId});go(await call("oauth2/continue",{postLogin:true}))}
      catch(error){buttons.forEach(button=>button.disabled=false);fail(error)}
    }
    async function load(){document.querySelector("#retry").hidden=true;try{
      const response=await fetch("/api/auth/organization/list",{credentials:"same-origin"});const items=await response.json();
      if(!response.ok)throw new Error(items.message||"Could not load your companies.");
      companyList.replaceChildren();
      if(!Array.isArray(items))throw new Error("Could not read your company memberships.");
      if(items.length===0){companyList.textContent="No company is linked to this account yet.";form.hidden=false;return}
      for(const item of items){
        const button=document.createElement("button");button.className="company";button.type="button";
        const name=document.createElement("span");name.textContent=item.name;
        const id=document.createElement("span");id.className="company-id";id.textContent="Company ID: "+item.id;
        button.append(name,id);button.addEventListener("click",()=>continueWithCompany(item.id));companyList.append(button);
      }
      createButton.hidden=false;
    }catch(error){fail(error);document.querySelector("#retry").hidden=false}}
    createButton.addEventListener("click",()=>{form.hidden=false;createButton.hidden=true;document.querySelector("#company-name").focus()});
    form.addEventListener("submit",async event=>{event.preventDefault();try{
      const submit=document.querySelector("#company-submit");const value=new FormData(form).get("name");if(typeof value!=="string")throw new Error("Enter a company name.");const name=value.trim();if(!name)throw new Error("Enter a company name.");
      submit.disabled=true;submit.textContent="Creating…";
      const base=name.toLowerCase().normalize("NFKD").replace(/[\\u0300-\\u036f]/g,"").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")||"company";
      const company=await call("organization/create",{name,slug:base+"-"+crypto.randomUUID().slice(0,8),keepCurrentActiveOrganization:false});
      if(typeof company.id!=="string")throw new Error("The company was created, but its ID was not returned.");
      await call("organization/set-active",{organizationId:company.id});
      const result=document.querySelector("#company-result");document.querySelector("#company-id").textContent=company.id;document.querySelector("#seed-command").textContent="npm run db:seed -- "+company.id;result.hidden=false;
      form.hidden=true;createButton.hidden=true;document.querySelector("#continue").hidden=false;
    }catch(error){fail(error)}finally{const submit=document.querySelector("#company-submit");submit.disabled=false;submit.textContent="Create company"}});
    document.querySelector("#continue").addEventListener("click",async()=>{try{go(await call("oauth2/continue",{postLogin:true}))}catch(error){fail(error)}});
    document.querySelector("#retry").addEventListener("click",()=>{document.querySelector("#error").textContent="";load()});
    load();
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
