"use strict";

const crypto = require("node:crypto");

const IMAGE_EXT = new Set([".jpg",".jpeg",".png",".gif",".webp",".bmp",".tif",".tiff",".heic",".avif"]);
const VIDEO_EXT = new Set([".mp4",".mkv",".mov",".avi",".webm",".m4v",".mpeg",".mpg"]);
const AUDIO_EXT = new Set([".mp3",".wav",".flac",".aac",".ogg",".m4a",".wma"]);
const ARCHIVE_EXT = new Set([".zip",".7z",".rar",".tar",".gz",".bz2"]);
const INSTALL_EXT = new Set([".exe",".msi",".msix",".appx",".apk"]);
const CODE_EXT = new Set([".js",".ts",".jsx",".tsx",".py",".html",".css",".json",".xml",".yml",".yaml",".sql",".c",".cpp",".h",".java",".php",".sh",".ps1"]);
const DOCUMENT_EXT = new Set([".pdf",".doc",".docx",".odt",".rtf",".txt",".md",".csv",".xls",".xlsx",".ppt",".pptx"]);
const RISK_EXT = new Set([".exe",".msi",".bat",".cmd",".ps1",".vbs",".vbe",".js",".jse",".wsf",".scr",".com",".hta",".reg",".dll",".lnk"]);
const SKIP_DIRS = new Set(["AppData","Windows","Program Files","Program Files (x86)","ProgramData","node_modules",".git","$Recycle.Bin","System Volume Information","Recovery","QBIT Backups"]);

function createFileOperations({ fs, path, app, dialog, shell, spawn }) {
  const fsp = fs.promises;
  const bases = {
    documentos: () => app.getPath("documents"),
    descargas: () => path.join(app.getPath("home"), "Downloads"),
    escritorio: () => app.getPath("desktop"),
    imagenes: () => app.getPath("pictures"),
    inicio: () => app.getPath("home")
  };

  function resolveFolder(base = "descargas", relative = "") {
    const key = String(base).toLocaleLowerCase("es").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const getBase = bases[key];
    if (!getBase) throw new Error("Elegí una ubicación permitida: documentos, descargas, escritorio, imágenes o inicio.");
    const root = path.resolve(getBase());
    const raw = String(relative || "").replace(/\\/g, "/");
    if (raw.length > 500 || path.isAbsolute(raw) || /^[a-z]:/i.test(raw) || raw.split("/").some(p => p === ".." || p === "." || p.includes(":") || p.includes("\0"))) {
      throw new Error("La ruta indicada no es válida o sale de la carpeta permitida.");
    }
    const target = path.resolve(root, raw);
    const rel = path.relative(root, target);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("La ruta sale de la carpeta permitida.");
    return { root, target };
  }

  async function assertNoSymlink(target) {
    const st = await fsp.lstat(target);
    if (st.isSymbolicLink()) throw new Error("Por seguridad, QBIT no opera sobre enlaces simbólicos.");
    return st;
  }

  async function assertDirectory(root) {
    const st = await assertNoSymlink(root);
    if (!st.isDirectory()) throw new Error("La ubicación elegida no es una carpeta.");
    const real = await fsp.realpath(root);
    const expected = path.resolve(root);
    if (path.resolve(real) !== expected) throw new Error("La carpeta apunta a una ubicación indirecta. Elegí una carpeta normal.");
    return st;
  }

  async function walk(root, { recursive = true, maxFiles = 2000, maxDepth = 5 } = {}) {
    const files = [];
    async function visit(dir, depth) {
      if (files.length >= maxFiles || depth > maxDepth) return;
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (files.length >= maxFiles) break;
        if (ent.name.startsWith(".") || ent.name.startsWith("$")) continue;
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isFile()) {
          try {
            const st = await fsp.stat(full);
            files.push({ path: full, name: ent.name, ext: path.extname(ent.name).toLowerCase(), size: st.size, mtime: st.mtime, ctime: st.birthtime });
          } catch {}
        } else if (recursive && ent.isDirectory() && !SKIP_DIRS.has(ent.name)) {
          await visit(full, depth + 1);
        }
      }
    }
    await visit(root, 0);
    return files;
  }

  function category(ext) {
    if (IMAGE_EXT.has(ext)) return "Imágenes";
    if (VIDEO_EXT.has(ext)) return "Videos";
    if (AUDIO_EXT.has(ext)) return "Audio";
    if (ARCHIVE_EXT.has(ext)) return "Comprimidos";
    if (INSTALL_EXT.has(ext)) return "Instaladores";
    if (CODE_EXT.has(ext)) return "Código";
    if (DOCUMENT_EXT.has(ext)) return "Documentos";
    return "Otros";
  }

  async function uniquePath(target) {
    if (!await fsp.stat(target).then(() => true, () => false)) return target;
    const dir = path.dirname(target), ext = path.extname(target), stem = path.basename(target, ext);
    for (let n = 2; n < 10000; n++) {
      const candidate = path.join(dir, stem + " (" + n + ")" + ext);
      if (!await fsp.stat(candidate).then(() => true, () => false)) return candidate;
    }
    throw new Error("No pude generar un nombre libre para " + path.basename(target) + ".");
  }

  async function confirm(title, message, detail) {
    const result = await dialog.showMessageBox({
      type: "warning", title, message, detail,
      buttons: ["Cancelar", "Confirmar"], defaultId: 0, cancelId: 0, noLink: true
    });
    return result.response === 1;
  }

  async function movePlan(items, destinationFor, title, description) {
    const plan = [];
    for (const item of items) {
      const dir = destinationFor(item);
      if (!dir || path.resolve(path.dirname(item.path)) === path.resolve(dir)) continue;
      const target = await uniquePath(path.join(dir, item.name));
      plan.push({ item, target });
    }
    if (!plan.length) return { ok: true, message: "No encontré archivos que necesitaran cambios." };
    const sample = plan.slice(0, 8).map(x => "• " + x.item.name + " → " + path.basename(path.dirname(x.target))).join("\n");
    const yes = await confirm(title, description, plan.length + " archivo(s) cambiarán de ubicación. No se sobrescribirá ningún archivo.\n\n" + sample + (plan.length > 8 ? "\n… y " + (plan.length - 8) + " más." : ""));
    if (!yes) return { ok: true, cancelled: true, message: "Cancelaste la operación. No se movió ningún archivo." };
    let moved = 0;
    for (const p of plan) {
      try { await fsp.mkdir(path.dirname(p.target), { recursive: true }); await fsp.rename(p.item.path, p.target); moved++; } catch {}
    }
    return { ok: true, message: "Moví " + moved + " de " + plan.length + " archivo(s).", moved, planned: plan.length };
  }

  async function organize(args, mode) {
    const base = mode === "desktop" ? "escritorio" : mode === "photos" ? "imagenes" : String(args.base || (mode === "downloads" ? "descargas" : "descargas"));
    const { target: root } = resolveFolder(base, args.folder || "");
    const st = await assertNoSymlink(root);
    if (!st.isDirectory()) throw new Error("La ubicación elegida no es una carpeta.");
    const items = await walk(root, { recursive: false, maxFiles: 1500 });
    const filtered = mode === "photos" ? items.filter(x => IMAGE_EXT.has(x.ext)) : items;
    if (!filtered.length) return { ok: true, message: "No encontré archivos para organizar en esa carpeta." };
    return movePlan(filtered, item => path.join(root, mode === "photos" ? path.join(String(item.mtime.getFullYear()), String(item.mtime.getFullYear()) + "-" + String(item.mtime.getMonth()+1).padStart(2,"0")) : category(item.ext)), "Organizar archivos con QBIT", "QBIT los agrupará por tipo. Los archivos originales no se eliminan.");
  }

  async function renameBatch(args) {
    const { target: root } = resolveFolder(args.base || "descargas", args.folder || "");
    const st = await assertNoSymlink(root);
    if (!st.isDirectory()) throw new Error("La ubicación elegida no es una carpeta.");
    const query = String(args.query || "").toLocaleLowerCase("es");
    const prefix = String(args.prefix || "");
    const suffix = String(args.suffix || "");
    if ((!prefix && !suffix) || prefix.length > 60 || suffix.length > 60 || !/^[\p{L}\p{N} _.-]*$/u.test(prefix) || !/^[\p{L}\p{N} _.-]*$/u.test(suffix)) throw new Error("Indicá un prefijo o sufijo de hasta 60 caracteres, usando letras, números, espacios, puntos, guiones o guiones bajos.");
    const items = (await walk(root, { recursive: false, maxFiles: 500 })).filter(x => !query || x.name.toLocaleLowerCase("es").includes(query));
    if (!items.length) return { ok: true, message: "No encontré archivos que coincidan." };
    const plan = items.map((x, i) => ({ from: x.path, to: path.join(root, prefix + path.basename(x.name, x.ext) + suffix + x.ext), name: x.name, index: i + 1 }));
    const names = new Set();
    for (const p of plan) {
      const key = p.to.toLocaleLowerCase("es");
      if (names.has(key) || (p.to !== p.from && await fsp.stat(p.to).then(() => true, () => false))) throw new Error("El cambio generaría nombres repetidos o ya existentes. No hice cambios.");
      names.add(key);
    }
    const yes = await confirm("Renombrar archivos", "QBIT va a renombrar " + plan.length + " archivo(s).", plan.slice(0,8).map(x => "• " + x.name + " → " + path.basename(x.to)).join("\n") + (plan.length > 8 ? "\n… y " + (plan.length-8) + " más." : ""));
    if (!yes) return { ok: true, cancelled: true, message: "Cancelaste el renombrado." };
    for (const p of plan) await fsp.rename(p.from, p.to);
    return { ok: true, message: "Renombré " + plan.length + " archivo(s).", count: plan.length };
  }

  async function hashFile(filePath) {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest("hex");
  }

  async function duplicates(args) {
    const { target: root } = resolveFolder(args.base || "documentos", args.folder || "");
    await assertDirectory(root);
    const items = await walk(root, { recursive: true, maxFiles: 2000 });
    const bySize = new Map();
    for (const x of items) {
      if (x.size < 1 || x.size > 150 * 1024 * 1024) continue;
      if (!bySize.has(x.size)) bySize.set(x.size, []);
      bySize.get(x.size).push(x);
    }
    const groups = [];
    for (const group of bySize.values()) {
      if (group.length < 2) continue;
      const hashed = new Map();
      for (const x of group) {
        try {
          const hash = await hashFile(x.path);
          if (!hashed.has(hash)) hashed.set(hash, []);
          hashed.get(hash).push(x);
        } catch {}
      }
      for (const same of hashed.values()) if (same.length > 1) groups.push(same.map(x => x.path));
    }
    return { ok: true, message: groups.length ? "Grupos de archivos idénticos (" + groups.length + "):\n" + groups.slice(0,20).map((g,i) => (i+1)+".\n"+g.map(p=>"• "+p).join("\n")).join("\n") : "No encontré duplicados exactos en el área revisada.", groups };
  }

  async function largest(args) {
    const { target: root } = resolveFolder(args.base || "inicio", args.folder || "");
    await assertDirectory(root);
    const items = await walk(root, { recursive: true, maxFiles: 2500 });
    const top = items.sort((a,b)=>b.size-a.size).slice(0,20);
    return { ok:true, message: top.length ? "Archivos más grandes:\n"+top.map((x,i)=>(i+1)+". "+x.name+" · "+(x.size/1048576).toFixed(2)+" MB\n   "+x.path).join("\n") : "No encontré archivos en esa ubicación." };
  }

  async function storage(args) {
    const { target: root } = resolveFolder(args.base || "inicio", args.folder || "");
    await assertDirectory(root);
    const items = await walk(root, { recursive: true, maxFiles: 3000 });
    const byExt = new Map(), byFolder = new Map();
    for (const x of items) {
      const ext = x.ext || "(sin extensión)";
      byExt.set(ext,(byExt.get(ext)||0)+x.size);
      const folder = path.relative(root,path.dirname(x.path)).split(path.sep)[0] || "(raíz)";
      byFolder.set(folder,(byFolder.get(folder)||0)+x.size);
    }
    const fmt = n => (n/1048576).toFixed(1)+" MB";
    const topExt=[...byExt].sort((a,b)=>b[1]-a[1]).slice(0,10);
    const topFolder=[...byFolder].sort((a,b)=>b[1]-a[1]).slice(0,10);
    return {ok:true,message:"Análisis de almacenamiento · "+items.length+" archivos\n\nPor carpeta:\n"+topFolder.map(([k,v])=>"• "+k+": "+fmt(v)).join("\n")+"\n\nPor tipo:\n"+topExt.map(([k,v])=>"• "+k+": "+fmt(v)).join("\n")+"\n\nTamaño contabilizado: "+fmt(items.reduce((s,x)=>s+x.size,0))};
  }

  async function createStructure(args) {
    const { root, target } = resolveFolder(args.base || "documentos", args.folder || "");
    const folders = Array.isArray(args.folders) ? args.folders.slice(0,80) : [];
    if (!folders.length) throw new Error("Indicá una lista de carpetas para crear.");
    const created = [];
    for (const rel of folders) {
      const raw = String(rel);
      const resolved = path.resolve(target, raw);
      const back = path.relative(root, resolved);
      if (!raw || path.isAbsolute(raw) || back === ".." || back.startsWith(".."+path.sep) || raw.split(/[\\/]/).some(p=>p===".."||p==="."||p.includes(":"))) throw new Error("Una de las carpetas contiene una ruta no permitida: "+raw);
      await fsp.mkdir(resolved,{recursive:true});
      created.push(raw);
    }
    return {ok:true,message:"Estructura creada: "+created.length+" carpeta(s).\n"+created.map(x=>"• "+x).join("\n")};
  }

  async function smartMove(args) {
    const query = String(args.query || "");
    if (!query.trim()) throw new Error("Indicá el nombre del archivo que querés mover.");
    const { target: root } = resolveFolder(args.base || "descargas", args.folder || "");
    const candidates = (await walk(root,{recursive:true,maxFiles:2000})).filter(x=>x.name.toLocaleLowerCase("es").includes(query.toLocaleLowerCase("es")));
    if (!candidates.length) throw new Error("No encontré ese archivo en la carpeta indicada.");
    if (candidates.length > 1) throw new Error("Encontré varios archivos. Hacé la búsqueda más específica para evitar mover el archivo equivocado.");
    const item = candidates[0], dest = path.join(root,category(item.ext));
    if (path.resolve(path.dirname(item.path)) === path.resolve(dest)) return {ok:true,message:"Ese archivo ya está en la carpeta "+category(item.ext)+"."};
    const target = await uniquePath(path.join(dest,item.name));
    const yes = await confirm("Mover archivo", "QBIT identificó "+item.name+" como «"+category(item.ext)+"».", "Destino: "+dest+"\n¿Querés moverlo?");
    if (!yes) return {ok:true,cancelled:true,message:"No moví el archivo."};
    await fsp.mkdir(dest,{recursive:true}); await fsp.rename(item.path,target);
    return {ok:true,message:"Moví "+item.name+" a "+dest+"."};
  }

  async function cleanup(args) {
    const { target: root } = resolveFolder(args.base || "descargas", args.folder || "");
    await assertDirectory(root);
    const days = Math.max(30,Math.min(3650,Number(args.days)||180));
    const cutoff = Date.now()-days*86400000;
    const tempExt = new Set([".tmp",".temp",".bak",".old",".dmp"]);
    const candidates = (await walk(root,{recursive:true,maxFiles:2000})).filter(x=>tempExt.has(x.ext)||x.mtime.getTime()<cutoff);
    if (!candidates.length) return {ok:true,message:"No encontré archivos antiguos o temporales para revisar."};
    const sample=candidates.slice(0,12).map(x=>"• "+x.name+" · "+(x.size/1024).toFixed(1)+" KB").join("\n");
    const yes=await confirm("Revisar limpieza", "Encontré "+candidates.length+" archivo(s) temporal(es) o con más de "+days+" días.", sample+"\n\nQBIT los enviará a la Papelera de reciclaje, no los borrará definitivamente.");
    if(!yes)return{ok:true,cancelled:true,message:"Cancelaste la limpieza. No se modificaron archivos."};
    let trashed=0;
    for(const x of candidates){try{await shell.trashItem(x.path);trashed++;}catch{}}
    return{ok:true,message:"Envié "+trashed+" de "+candidates.length+" archivo(s) a la Papelera de reciclaje."};
  }

  async function forgotten(args) {
    const { target: root } = resolveFolder(args.base || "documentos", args.folder || "");
    await assertDirectory(root);
    const days = Math.max(30,Math.min(3650,Number(args.days)||180)), cutoff=Date.now()-days*86400000;
    const old=(await walk(root,{recursive:true,maxFiles:2000})).filter(x=>x.mtime.getTime()<cutoff).sort((a,b)=>a.mtime-b.mtime).slice(0,50);
    return{ok:true,message:old.length?"Archivos sin modificar hace más de "+days+" días:\n"+old.map(x=>"• "+x.name+" · "+x.mtime.toLocaleDateString("es-AR")+"\n  "+x.path).join("\n"):"No encontré archivos con esa antigüedad."};
  }

  async function backup(args) {
    const { target: source } = resolveFolder(args.base || "documentos", args.folder || "");
    const st=await assertNoSymlink(source);if(!st.isDirectory())throw new Error("La carpeta de origen no es válida.");
    const files=await walk(source,{recursive:true,maxFiles:3000});
    const total=files.reduce((s,x)=>s+x.size,0);
    if(total>1024*1024*1024)throw new Error("La copia supera el límite de 1 GB. Elegí una carpeta más pequeña.");
    const destRoot=path.join(app.getPath("documents"),"QBIT Backups");
    await fsp.mkdir(destRoot,{recursive:true});
    const stamp=new Date().toISOString().replace(/[:.]/g,"-");
    const dest=path.join(destRoot,path.basename(source)+"-"+stamp);
    const yes=await confirm("Crear copia de seguridad","QBIT va a copiar "+files.length+" archivo(s) ("+(total/1048576).toFixed(1)+" MB).","Origen: "+source+"\nDestino: "+dest+"\nLos originales no se modificarán.");
    if(!yes)return{ok:true,cancelled:true,message:"Cancelaste la copia de seguridad."};
    for(const x of files){const rel=path.relative(source,x.path),to=path.join(dest,rel);await fsp.mkdir(path.dirname(to),{recursive:true});await fsp.copyFile(x.path,to,fs.constants.COPYFILE_EXCL);}
    return{ok:true,message:"Copia de seguridad creada en "+dest+"."};
  }

  async function suspicious(args) {
    const { target: root } = resolveFolder(args.base || "descargas", args.folder || "");
    await assertDirectory(root);
    const items=await walk(root,{recursive:true,maxFiles:2000});
    const found=items.filter(x=>RISK_EXT.has(x.ext));
    return{ok:true,message:found.length?"Archivos que conviene revisar ("+found.length+"):\n"+found.slice(0,80).map(x=>"• "+x.name+" · "+x.ext+"\n  "+x.path).join("\n"):"No encontré extensiones ejecutables o potencialmente sensibles en esa ubicación.",note:"Esto es una revisión por extensión, no un análisis antivirus ni una confirmación de que un archivo sea malicioso."};
  }

  async function compare(args) {
    const a=String(args.fileA||""),b=String(args.fileB||"");
    if(!a||!b)throw new Error("Indicá fileA y fileB con las rutas relativas de los dos documentos.");
    const {target:root}=resolveFolder(args.base||"documentos","");
    const resolveInside=async rel=>{const raw=String(rel).replace(/\\/g,"/");if(path.isAbsolute(raw)||raw.split("/").some(p=>!p||p===".."||p==="."))throw new Error("La ruta del documento no es válida.");const p=path.resolve(root,raw),r=path.relative(root,p);if(r.startsWith("..")||path.isAbsolute(r))throw new Error("La ruta sale de la carpeta seleccionada.");const st=await assertNoSymlink(p);if(!st.isFile()||st.size>1024*1024)throw new Error("Solo puedo comparar documentos de texto de hasta 1 MB.");return fsp.readFile(p,"utf8");};
    const [ta,tb]=await Promise.all([resolveInside(a),resolveInside(b)]);
    if(ta===tb)return{ok:true,message:"Los dos documentos tienen exactamente el mismo contenido."};
    const la=ta.split(/\r?\n/),lb=tb.split(/\r?\n/),max=Math.max(la.length,lb.length),diff=[];
    for(let i=0;i<max&&diff.length<80;i++)if(la[i]!==lb[i])diff.push("Línea "+(i+1)+":\n  A: "+(la[i]??"(sin línea)")+"\n  B: "+(lb[i]??"(sin línea)"));
    return{ok:true,message:"Los documentos son diferentes. Diferencias detectadas: "+diff.length+(diff.length?"\n"+diff.join("\n"):"")};
  }

  async function batch(args) {
    const action=String(args.operation||"");
    if(!["copy","move"].includes(action))throw new Error("La operación por lote admite copy o move.");
    const {target:root}=resolveFolder(args.base||"descargas",args.folder||"");
    await assertDirectory(root);
    const destBase=String(args.destinationBase||args.base||"descargas");
    const {target:destRoot}=resolveFolder(destBase,String(args.destinationFolder||"Organizados"));
    const filter=String(args.query||"").toLocaleLowerCase("es");
    const items=(await walk(root,{recursive:false,maxFiles:500})).filter(x=>!filter||x.name.toLocaleLowerCase("es").includes(filter));
    if(!items.length)return{ok:true,message:"No encontré archivos para procesar."};
    if(action==="move" && path.resolve(root)===path.resolve(destRoot))throw new Error("La carpeta de destino tiene que ser distinta de la carpeta de origen.");
    const yes=await confirm("Operación por lote", "QBIT va a "+(action==="copy"?"copiar ":"mover ")+items.length+" archivo(s).","Origen: "+root+"\nDestino: "+destRoot+"\nNo se sobrescribirán archivos existentes.");
    if(!yes)return{ok:true,cancelled:true,message:"Cancelaste la operación por lote."};
    await fsp.mkdir(destRoot,{recursive:true});let count=0;
    for(const x of items){try{const dest=await uniquePath(path.join(destRoot,x.name));if(action==="copy")await fsp.copyFile(x.path,dest,fs.constants.COPYFILE_EXCL);else await fsp.rename(x.path,dest);count++;}catch{}}
    return{ok:true,message:(action==="copy"?"Copié ":"Moví ")+count+" de "+items.length+" archivo(s)."};
  }

  async function recover() {
    const child=spawn("explorer.exe",["shell:RecycleBinFolder"],{detached:true,stdio:"ignore",windowsHide:false,shell:false});
    child.unref();
    return{ok:true,message:"Abrí la Papelera de reciclaje para que puedas revisar y restaurar archivos."};
  }

  return async function execute(action,args={}) {
    switch(action) {
      case "organize": return organize(args,"organize");
      case "sort_desktop": return organize(args,"desktop");
      case "classify_downloads": return organize(args,"downloads");
      case "organize_photos": return organize(args,"photos");
      case "duplicates": return duplicates(args);
      case "rename_batch": return renameBatch(args);
      case "cleanup": return cleanup(args);
      case "largest": return largest(args);
      case "storage": return storage(args);
      case "create_structure": return createStructure(args);
      case "smart_move": return smartMove(args);
      case "forgotten": return forgotten(args);
      case "backup": return backup(args);
      case "suspicious": return suspicious(args);
      case "compare": return compare(args);
      case "batch": return batch(args);
      case "recover": return recover();
      default: throw new Error("Operación de archivos desconocida: "+action);
    }
  };
}

module.exports = { createFileOperations };
