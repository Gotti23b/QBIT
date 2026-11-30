import * as THREE from "./vendor/three.module.min.js";
import { OrbitControls } from "./vendor/OrbitControls.js";
import * as CANNON from "./vendor/cannon-es.js";
const $=id=>document.getElementById(id);
const viewport=$("viewport"),scene=new THREE.Scene();scene.background=new THREE.Color(0x080e14);scene.fog=new THREE.Fog(0x080e14,24,65);
const camera=new THREE.PerspectiveCamera(48,1,.1,150);camera.position.set(10,9,12);
const renderer=new THREE.WebGLRenderer({antialias:true,alpha:false});renderer.setPixelRatio(Math.min(devicePixelRatio,2));renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFSoftShadowMap;renderer.outputColorSpace=THREE.SRGBColorSpace;viewport.appendChild(renderer.domElement);
const controls=new OrbitControls(camera,renderer.domElement);controls.target.set(0,1,0);controls.enableDamping=true;controls.maxPolarAngle=Math.PI*.49;controls.minDistance=4;controls.maxDistance=45;
scene.add(new THREE.HemisphereLight(0xa8d9e8,0x15202b,2));const sun=new THREE.DirectionalLight(0xffffff,2.3);sun.position.set(-7,14,8);sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);scene.add(sun);
const world=new CANNON.World({gravity:new CANNON.Vec3(0,-9.82,0)});world.broadphase=new CANNON.SAPBroadphase(world);world.allowSleep=true;world.defaultContactMaterial.friction=.72;world.defaultContactMaterial.restitution=.08;
const groundMat=new CANNON.Material("ground"),objectMat=new CANNON.Material("objects");world.addContactMaterial(new CANNON.ContactMaterial(groundMat,objectMat,{friction:.8,restitution:.04}));
const floor=new THREE.Mesh(new THREE.PlaneGeometry(40,40),new THREE.MeshStandardMaterial({color:0x101d27,roughness:.92,metalness:.08}));floor.rotation.x=-Math.PI/2;floor.receiveShadow=true;scene.add(floor);const floorBody=new CANNON.Body({mass:0,material:groundMat,shape:new CANNON.Plane()});floorBody.quaternion.setFromEuler(-Math.PI/2,0,0);world.addBody(floorBody);
const grid=new THREE.GridHelper(40,40,0x2c7887,0x203440);grid.position.y=.012;scene.add(grid);
const objects=[];let selected=null,agent=null,paused=false,mode="manual",seq=0;const raycaster=new THREE.Raycaster(),pointer=new THREE.Vector2();let toastTimer;
function toast(s){$("toast").textContent=s;$("toast").classList.add("visible");clearTimeout(toastTimer);toastTimer=setTimeout(()=>$("toast").classList.remove("visible"),2600)}
function log(message,type="info"){const box=$("activityLog");if(box.querySelector(".log-empty"))box.innerHTML="";const row=document.createElement("div");row.className="log-entry";const time=document.createElement("time");time.textContent=new Date().toLocaleTimeString("es-AR");row.append(time,document.createTextNode(message));box.prepend(row);while(box.children.length>35)box.lastChild.remove()}
function updateCount(){$("sceneCount").textContent=objects.length+" objetos"}
function makeObject(type,position={x:(Math.random()-.5)*3,y:2+Math.random(),z:(Math.random()-.5)*3},opts={}){if(objects.length>=180)throw Error("El escenario alcanzó el límite de 180 objetos.");let mesh,shape,mass=1,color=opts.color||0x3ac9df,sx=opts.sx,sy=opts.sy,sz=opts.sz;
 const mat=()=>new THREE.MeshStandardMaterial({color,roughness:.55,metalness:.12});
 if(type==="box"||type==="wall"||type==="plank"||type==="ramp"){sx=sx||(type==="wall"?3:type==="plank"?2.4:type==="ramp"?2.5:1);sy=sy||(type==="wall"?2.2:type==="plank"?.22:type==="ramp"?.24:1);sz=sz||(type==="wall"?.35:type==="plank"?.7:type==="ramp"?1:1);mesh=new THREE.Mesh(new THREE.BoxGeometry(sx,sy,sz),mat());shape=new CANNON.Box(new CANNON.Vec3(sx/2,sy/2,sz/2));if(type==="wall")mass=0;if(type==="ramp"&&!opts.rotation)opts.rotation={x:0,y:0,z:-20}}
 else if(type==="sphere"){const radius=opts.radius||.55;mesh=new THREE.Mesh(new THREE.SphereGeometry(radius,32,24),mat());shape=new CANNON.Sphere(radius)}
 else if(type==="cylinder"){const radius=opts.radius||.48,height=opts.height||1.15;mesh=new THREE.Mesh(new THREE.CylinderGeometry(radius,radius,height,32),mat());shape=new CANNON.Cylinder(radius,radius,height,24)}
 else if(type==="cone"){const radius=opts.radius||.52,height=opts.height||1.2;mesh=new THREE.Mesh(new THREE.ConeGeometry(radius,height,32),mat());shape=new CANNON.Cylinder(0,radius,height,24)}
 else if(type==="capsule"){const radius=opts.radius||.4;mesh=new THREE.Mesh(new THREE.CapsuleGeometry(radius,.65,8,20),mat());shape=new CANNON.Sphere(radius+.3)}
 else throw Error("Tipo de objeto desconocido.");
 mesh.castShadow=true;mesh.receiveShadow=true;mesh.position.set(position.x,position.y,position.z);if(opts.rotation)mesh.rotation.set((opts.rotation.x||0)*Math.PI/180,(opts.rotation.y||0)*Math.PI/180,(opts.rotation.z||0)*Math.PI/180);scene.add(mesh);
 const body=new CANNON.Body({mass,material:objectMat,shape,position:new CANNON.Vec3(position.x,position.y,position.z),linearDamping:.08,angularDamping:.16});body.quaternion.set(mesh.quaternion.x,mesh.quaternion.y,mesh.quaternion.z,mesh.quaternion.w);if(mass===0)body.type=CANNON.Body.STATIC;world.addBody(body);
 const item={id:"obj-"+(++seq),type,mesh,body};mesh.userData.item=item;objects.push(item);updateCount();log(({wall:"Pared",sphere:"Esfera",cylinder:"Cilindro",cone:"Cono",capsule:"Cápsula",plank:"Tabla",ramp:"Rampa"}[type]||"Cubo")+" creado.");return item}
function makeAgent(position={x:0,y:1.1,z:0}){if(agent){toast("Ya hay un agente en este escenario.");return agent}
function makeInteractiveObject(type,position={x:(Math.random()-.5)*4,y:0,z:(Math.random()-.5)*4}){
 if(objects.length>=180)throw Error("El escenario alcanzó el límite de 180 objetos.");
 const root=new THREE.Group();root.position.set(position.x,position.y,position.z);scene.add(root);
 let body,decoration=null,item,shape;
 const material=(color,metalness=.12)=>new THREE.MeshStandardMaterial({color,roughness:.48,metalness});
 const addBox=(parent,size,pos,color)=>{const m=new THREE.Mesh(new THREE.BoxGeometry(...size),material(color));m.position.set(...pos);m.castShadow=true;m.receiveShadow=true;parent.add(m);return m};
 if(type==="door"){
  const width=1.8,height=2.2,depth=.12;
  const leaf=new THREE.Group();root.add(leaf);
  addBox(leaf,[width,height,depth],[width/2,height/2,0],0x3aa9bd);
  addBox(leaf,[.08,height*.82,.035],[width*.82,height/2,.085],0x17434f);
  const knob=new THREE.Mesh(new THREE.SphereGeometry(.07,16,12),material(0xe5c36b,.7));knob.position.set(width-.16,height*.48,.12);leaf.add(knob);
  decoration=new THREE.Group();scene.add(decoration);
  addBox(decoration,[.12,height+.12,.2],[position.x-width/2,position.y+(height+.12)/2,position.z],0x536b78);
  addBox(decoration,[.12,height+.12,.2],[position.x+width/2,position.y+(height+.12)/2,position.z],0x536b78);
  addBox(decoration,[width+.12,.12,.2],[position.x,position.y+height+.06,position.z],0x536b78);
  shape=new CANNON.Box(new CANNON.Vec3(width/2,height/2,depth/2));
  body=new CANNON.Body({mass:0,shape,position:new CANNON.Vec3(position.x+width/2,position.y+height/2,position.z)});
  body.type=CANNON.Body.KINEMATIC;
  item={id:"obj-"+(++seq),type,mesh:root,body,leaf,width,height,depth,angle:0,targetOpen:false,decoration};
  root.userData.item=item;updateDoorPose(item);
 }else if(type==="lever"){
  const base=new THREE.Mesh(new THREE.CylinderGeometry(.32,.38,.18,24),material(0x536b78,.55));base.position.y=.09;base.castShadow=true;root.add(base);
  const pivot=new THREE.Group();pivot.position.set(0,.18,0);root.add(pivot);
  const rod=new THREE.Mesh(new THREE.CylinderGeometry(.055,.075,.85,16),material(0xb9cbd3,.65));rod.position.y=.4;rod.castShadow=true;pivot.add(rod);
  const grip=new THREE.Mesh(new THREE.SphereGeometry(.14,18,14),material(0x39cfe3,.35));grip.position.y=.84;pivot.add(grip);
  body=new CANNON.Body({mass:0,shape:new CANNON.Sphere(.34),position:new CANNON.Vec3(position.x,position.y+.18,position.z)});
  item={id:"obj-"+(++seq),type,mesh:root,body,pivot,state:false,links:[]};root.userData.item=item;
 }else if(type==="button"){
  const base=new THREE.Mesh(new THREE.CylinderGeometry(.38,.42,.2,24),material(0x536b78,.5));base.position.y=.1;base.castShadow=true;root.add(base);
  const cap=new THREE.Mesh(new THREE.CylinderGeometry(.27,.3,.16,24),material(0xd94d61,.25));cap.position.y=.27;cap.castShadow=true;root.add(cap);
  body=new CANNON.Body({mass:0,shape:new CANNON.Sphere(.36),position:new CANNON.Vec3(position.x,position.y+.2,position.z)});
  item={id:"obj-"+(++seq),type,mesh:root,body,cap,state:false,links:[],pressUntil:0};root.userData.item=item;
 }else if(type==="vehicle"){
  const chassis=new THREE.Mesh(new THREE.BoxGeometry(1.25,.42,1.9),material(0x168da5,.4));chassis.position.y=.48;chassis.castShadow=true;root.add(chassis);
  const cabin=new THREE.Mesh(new THREE.BoxGeometry(.88,.48,.82),material(0x83cbd4,.3));cabin.position.set(0,.91,-.12);cabin.castShadow=true;root.add(cabin);
  const wheels=[];
  for(const x of [-.67,.67])for(const z of [-.62,.62]){const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.23,.23,.16,20),material(0x17232c,.05));wheel.rotation.z=Math.PI/2;wheel.position.set(x,.25,z);wheel.castShadow=true;root.add(wheel);wheels.push(wheel);}
  shape=new CANNON.Box(new CANNON.Vec3(.64,.48,.98));
  body=new CANNON.Body({mass:4,shape,position:new CANNON.Vec3(position.x,position.y+.55,position.z),linearDamping:.22,angularDamping:.72});
  item={id:"obj-"+(++seq),type,mesh:root,body,wheels,driving:false};root.userData.item=item;
 }else{scene.remove(root);throw Error("Tipo interactivo desconocido.");}
 if(type!=="door"&&type!=="vehicle")body.type=CANNON.Body.STATIC;
 world.addBody(body);objects.push(item);updateCount();log(({door:"Puerta",button:"Botón",lever:"Palanca",vehicle:"Vehículo"})[type]+" interactivo creado · "+item.id+".");return item;
}
function updateDoorPose(item){
 const half=item.width/2,c=Math.cos(item.angle),sn=Math.sin(item.angle);
 item.leaf.rotation.y=item.angle;
 item.body.position.set(item.mesh.position.x+c*half,item.mesh.position.y+item.height/2,item.mesh.position.z-sn*half);
 item.body.quaternion.setFromEuler(0,item.angle,0);item.body.aabbNeedsUpdate=true;world.broadphase.dirty=true;
}
function triggerLinks(source){
 for(const id of source.links||[]){const target=objects.find(o=>o.id===id);if(target?.type==="door"){target.targetOpen=!!source.state;log((source.state?"Abriendo ":"Cerrando ")+ "puerta vinculada "+target.id+".");}}
}
function interactObject(item){
 if(!item)return;
 if(item.type==="door"){item.targetOpen=!item.targetOpen;log((item.targetOpen?"Abriendo ":"Cerrando ")+"puerta "+item.id+".");}
 else if(item.type==="lever"){item.state=!item.state;triggerLinks(item);log("Palanca "+item.id+": "+(item.state?"ACTIVADA":"DESACTIVADA")+".");}
 else if(item.type==="button"){item.state=!item.state;item.pressUntil=performance.now()+180;triggerLinks(item);log("Botón "+item.id+": "+(item.state?"ACTIVADO":"DESACTIVADO")+".");}
 else if(item.type==="vehicle"){item.driving=!item.driving;if(item.driving){const direction=new THREE.Vector3(0,0,-1).applyQuaternion(item.mesh.quaternion);item.body.velocity.set(direction.x*4,item.body.velocity.y,direction.z*4);log("Vehículo "+item.id+" en marcha.");}else{item.body.velocity.x=0;item.body.velocity.z=0;log("Vehículo "+item.id+" detenido.");}}
 else toast("Este objeto no tiene una acción interactiva.");
}
function updateInteractiveObjects(dt){
 for(const item of objects){
  if(item.type==="door"){const target=item.targetOpen?Math.PI/2:0;const diff=target-item.angle;item.angle+=THREE.MathUtils.clamp(diff,-dt*2.8,dt*2.8);updateDoorPose(item);}
  else if(item.type==="lever"){const target=item.state?-.72:0;item.pivot.rotation.z=THREE.MathUtils.damp(item.pivot.rotation.z,target,12,dt);}
  else if(item.type==="button"){const down=item.state&&performance.now()<item.pressUntil;item.cap.position.y=THREE.MathUtils.damp(item.cap.position.y,down?.19:.27,18,dt);}
  else if(item.type==="vehicle"){const speed=Math.hypot(item.body.velocity.x,item.body.velocity.z);if(speed>.05)for(const wheel of item.wheels)wheel.rotation.x+=speed*dt*2.5;}
 }
}
function renderItemActions(){
 const box=$("objectActions"),button=$("interactSelected"),hint=$("objectActionHint");
 if(!box||!button||!hint)return;
 if(!selected||!["door","button","lever","vehicle"].includes(selected.type)){box.hidden=true;return;}
 box.hidden=false;
 if(selected.type==="door"){button.textContent=selected.targetOpen?"Cerrar puerta":"Abrir puerta";hint.textContent="La hoja gira sobre su bisagra y bloquea el paso al cerrarse.";}
 else if(selected.type==="button"){button.textContent="Presionar botón";hint.textContent="Puede activar una puerta si está conectado a ella.";}
 else if(selected.type==="lever"){button.textContent=selected.state?"Bajar palanca":"Activar palanca";hint.textContent="Puede abrir o cerrar puertas vinculadas.";}
 else{button.textContent=selected.driving?"Detener vehículo":"Conducir (−Z)";hint.textContent="El vehículo tiene cuerpo físico y responde a la gravedad y colisiones.";}
}
$("interactSelected")?.addEventListener("click",()=>{if(selected)interactObject(selected);renderItemActions();});
const group=new THREE.Group();const bodyMesh=new THREE.Mesh(new THREE.CapsuleGeometry(.38,.65,5,12),new THREE.MeshStandardMaterial({color:0x40d5e8,roughness:.4,metalness:.25}));bodyMesh.castShadow=true;group.add(bodyMesh);const visor=new THREE.Mesh(new THREE.BoxGeometry(.48,.13,.09),new THREE.MeshStandardMaterial({color:0x07131b,emissive:0x0b6a7d,emissiveIntensity:.9}));visor.position.set(0,.16,.32);group.add(visor);group.position.set(position.x,position.y,position.z);scene.add(group);const shape=new CANNON.Sphere(.4),b=new CANNON.Body({mass:2,material:objectMat,shape,position:new CANNON.Vec3(position.x,position.y,position.z),linearDamping:.72,angularDamping:1});b.fixedRotation=true;b.updateMassProperties();world.addBody(b);agent={id:"agent-01",mesh:group,body:b,heading:0};group.userData.item=agent;log("Agente experimental incorporado al mundo.");$("agentDescription").textContent="Agente local creado · listo para recibir instrucciones";return agent}
function refreshInspector(){const fields=$("transformEditor").querySelectorAll("[data-transform]");const enabled=!!selected;for(const field of fields)field.disabled=!enabled;$("applyTransform").disabled=!enabled;document.querySelectorAll("[data-nudge]").forEach(b=>b.disabled=!enabled);if(!selected)return;const p=selected.body.position,e=new THREE.Euler().setFromQuaternion(selected.body.quaternion,"XYZ");const values={x:p.x,y:p.y,z:p.z,rx:THREE.MathUtils.radToDeg(e.x),ry:THREE.MathUtils.radToDeg(e.y),rz:THREE.MathUtils.radToDeg(e.z)};fields.forEach(f=>{f.value=Number(values[f.dataset.transform]||0).toFixed(2)})}
function select(item){selected=item;$("selectionInfo").className=item?"selection-value":"selection-empty";$("selectionInfo").textContent=item?(item===agent?"Agente experimental":item.type+" · "+item.id):"Seleccioná un objeto en el mundo.";$("deleteSelected").disabled=!item;refreshInspector();renderItemActions()}
function syncBodyTransform(item){if(item.type==="door"){updateDoorPose(item);refreshInspector();return}const e=item.mesh.rotation,offset=item.type==="vehicle"?.55:(item.type==="lever"||item.type==="button")?.18:0;item.body.position.set(item.mesh.position.x,item.mesh.position.y+offset,item.mesh.position.z);item.body.quaternion.setFromEuler(e.x,e.y,e.z);item.body.aabbNeedsUpdate=true;item.body.wakeUp();world.broadphase.dirty=true;refreshInspector()}
function applyInspector(){if(!selected)return;const get=k=>Number($("transformEditor").querySelector('[data-transform="'+k+'"]').value)||0;selected.mesh.position.set(get("x"),get("y"),get("z"));selected.mesh.rotation.set(THREE.MathUtils.degToRad(get("rx")),THREE.MathUtils.degToRad(get("ry")),THREE.MathUtils.degToRad(get("rz")));syncBodyTransform(selected);log("Transformación precisa aplicada a "+(selected.id||"agente")+".")}
$("applyTransform").addEventListener("click",applyInspector);
$("transformEditor").addEventListener("keydown",e=>{if(e.key==="Enter")applyInspector()});
document.querySelectorAll("[data-nudge]").forEach(b=>b.addEventListener("click",()=>{if(!selected)return;const axis=b.dataset.nudge,step=Number(b.dataset.step);if(axis==="x"||axis==="y"||axis==="z")selected.mesh.position[axis]+=step;else selected.mesh.rotation[axis==="rx"?"x":axis==="ry"?"y":"z"]+=THREE.MathUtils.degToRad(step);syncBodyTransform(selected);log("Ajuste incremental aplicado: "+axis+" "+step)}));
document.querySelectorAll("[data-drag-plane]").forEach(b=>b.addEventListener("click",()=>{dragPlaneMode=b.dataset.dragPlane;document.querySelectorAll("[data-drag-plane]").forEach(x=>x.classList.toggle("active",x===b));toast("Plano de arrastre: "+dragPlaneMode.toUpperCase())}));
function removeItem(item){if(!item)return;if(item===agent){world.removeBody(agent.body);scene.remove(agent.mesh);agent=null;$("agentDescription").textContent="Esperando un agente";}else{world.removeBody(item.body);scene.remove(item.mesh);if(item.decoration)scene.remove(item.decoration);const i=objects.indexOf(item);if(i>=0)objects.splice(i,1)}select(null);updateCount();log("Elemento eliminado.")}
function clearScene(){for(const o of [...objects])removeItem(o);if(agent)removeItem(agent);log("Escenario limpiado.");}
function doAction(a){
 if(!a||typeof a!=="object")throw Error("Acción inválida.");
 const num=(v,d=0)=>Number.isFinite(Number(v))?Math.max(-20,Math.min(20,Number(v))):d;
 switch(a.type){
 case"add_box":return makeObject("box",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_sphere":return makeObject("sphere",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_cylinder":return makeObject("cylinder",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_cone":return makeObject("cone",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_capsule":return makeObject("capsule",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_plank":return makeObject("plank",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_ramp":return makeObject("ramp",{x:num(a.x),y:Math.max(.6,num(a.y,2)),z:num(a.z)});
 case"add_wall":return makeObject("wall",{x:num(a.x),y:Math.max(1.1,num(a.y,1.1)),z:num(a.z)});
 case"create_door":return makeInteractiveObject("door",{x:num(a.x),y:Math.max(0,num(a.y)),z:num(a.z)});
 case"create_button":return makeInteractiveObject("button",{x:num(a.x),y:Math.max(0,num(a.y)),z:num(a.z)});
 case"create_lever":return makeInteractiveObject("lever",{x:num(a.x),y:Math.max(0,num(a.y)),z:num(a.z)});
 case"create_vehicle":return makeInteractiveObject("vehicle",{x:num(a.x),y:Math.max(0,num(a.y)),z:num(a.z)});
 case"create_agent":return makeAgent();
 case"move_agent":if(!agent)makeAgent();agent.body.velocity.set(num(a.x),agent.body.velocity.y,num(a.z));return log("El agente recibió una orden de desplazamiento.");
 case"turn_agent":if(!agent)makeAgent();agent.heading+=num(a.degrees,90)*Math.PI/180;agent.mesh.rotation.y=agent.heading;return log("El agente cambió su orientación.");
 case"move_object":{const item=objects.find(o=>o.id===a.id);if(!item)throw Error("No se encontró el objeto indicado.");item.mesh.position.set(num(a.x),num(a.y,item.mesh.position.y),num(a.z));syncBodyTransform(item);return}
 case"rotate_object":{const item=objects.find(o=>o.id===a.id);if(!item)throw Error("No se encontró el objeto indicado.");item.mesh.rotation.set(THREE.MathUtils.degToRad(num(a.rx)),THREE.MathUtils.degToRad(num(a.ry)),THREE.MathUtils.degToRad(num(a.rz)));syncBodyTransform(item);return}
 case"use_object":{const item=objects.find(o=>o.id===a.id);if(!item)throw Error("No se encontró el objeto indicado.");return interactObject(item)}
 case"set_door":{const item=objects.find(o=>o.id===a.id&&o.type==="door");if(!item)throw Error("No se encontró la puerta indicada.");item.targetOpen=!!a.open;return log((item.targetOpen?"Abriendo ":"Cerrando ")+item.id+".")}
 case"connect_objects":{const source=objects.find(o=>o.id===a.source_id),target=objects.find(o=>o.id===a.target_id);if(!source||!target)throw Error("No se encontraron los objetos para conectar.");if(!["button","lever"].includes(source.type)||target.type!=="door")throw Error("Solo se pueden conectar botones o palancas con puertas.");source.links=source.links||[];if(!source.links.includes(target.id))source.links.push(target.id);log(source.type+" "+source.id+" conectado a puerta "+target.id+".");return}
 case"drive_vehicle":{const item=objects.find(o=>o.id===a.id&&o.type==="vehicle");if(!item)throw Error("No se encontró el vehículo indicado.");const x=num(a.x),z=num(a.z),length=Math.hypot(x,z)||1,speed=Math.max(0,Math.min(9,num(a.speed,5)));item.body.velocity.set(x/length*speed,item.body.velocity.y,z/length*speed);item.driving=true;return log("Vehículo "+item.id+" recibió una orden de conducción.")}
 case"stop_vehicle":{const item=objects.find(o=>o.id===a.id&&o.type==="vehicle");if(!item)throw Error("No se encontró el vehículo indicado.");item.body.velocity.x=0;item.body.velocity.z=0;item.driving=false;return log("Vehículo "+item.id+" detenido.")}
 case"wait":return log("El agente esperó.");
 default:throw Error("Acción no permitida: "+String(a.type))
 }
}
function applyActions(actions){if(!Array.isArray(actions)||!actions.length)throw Error("La IA no devolvió acciones válidas.");if(actions.length>20)throw Error("El límite es de 20 acciones por instrucción.");let done=0;for(const action of actions){doAction(action);done++}toast(done+" acción(es) ejecutada(s)");log("Se ejecutaron "+done+" acciones validadas.");}
function parseJson(text){const clean=String(text).replace(/^```(?:json)?/i,"").replace(/```$/,"").trim();const parsed=JSON.parse(clean);return Array.isArray(parsed)?parsed:parsed.actions}
function setMode(next){mode=next;document.querySelectorAll(".mode").forEach(b=>b.classList.toggle("active",b.dataset.mode===next));$("agentDescription").textContent=next==="manual"?"Construí el mundo y después conectá una IA":"La IA puede proponer la construcción del escenario";log(next==="manual"?"Modo de construcción manual.":"Modo de construcción asistida seleccionado.");}
document.querySelectorAll("[data-mode]").forEach(b=>b.addEventListener("click",()=>setMode(b.dataset.mode)));
document.querySelectorAll("[data-create]").forEach(b=>b.addEventListener("click",()=>{const type=b.dataset.create;if(type==="agent")makeAgent();else if(["door","button","lever","vehicle"].includes(type))makeInteractiveObject(type);else makeObject(type)}));
$("clearObjects").addEventListener("click",clearScene);$("deleteSelected").addEventListener("click",()=>removeItem(selected));$("clearLog").addEventListener("click",()=>$("activityLog").innerHTML='<div class="log-empty">Registro limpio.</div>');
$("pauseBtn").addEventListener("click",()=>{paused=!paused;$("pauseBtn").textContent=paused?"▶ Reanudar":"Ⅱ Pausar";$("simState").innerHTML=paused?"<i style='background:#d5a75b'></i> Simulación pausada":"<i></i> Simulación activa"});
$("resetBtn").addEventListener("click",()=>{clearScene();camera.position.set(10,9,12);controls.target.set(0,1,0);controls.update();paused=false;$("pauseBtn").textContent="Ⅱ Pausar";toast("Mundo reiniciado")});
$("demoBtn").addEventListener("click",()=>{clearScene();makeObject("wall",{x:0,y:1.1,z:-4},{sx:8,sy:2.2,sz:.3});makeObject("wall",{x:-4,y:1.1,z:0},{sx:.3,sy:2.2,sz:8});makeObject("box",{x:-1,y:2,z:-1});makeObject("sphere",{x:1,y:3,z:1});makeAgent({x:2,y:1,z:-2});toast("Escenario de prueba cargado")});
function askParent(prompt){return new Promise((resolve,reject)=>{const id="sbx-"+Date.now()+"-"+Math.random().toString(36).slice(2);const timer=setTimeout(()=>{pending.delete(id);reject(Error("La IA tardó demasiado en responder."))},90000);pending.set(id,{resolve,reject,timer});parent.postMessage({type:"qbit-sandbox:ask",id,prompt},"*")})}const pending=new Map();
window.addEventListener("message",event=>{if(event.source!==parent||!event.data||event.data.type!=="qbit-sandbox:answer")return;const p=pending.get(event.data.id);if(!p)return;clearTimeout(p.timer);pending.delete(event.data.id);event.data.ok?p.resolve(event.data.answer):p.reject(Error(event.data.error||"Error del conector"))});
$("connectInfo").addEventListener("click",()=>toast("Abrí QBIT Desktop → Conector de IA → Conectar extensiones."));
$("askAiBtn").addEventListener("click",async()=>{const goal=$("goalInput").value.trim();if(!goal){toast("Escribí una instrucción primero.");return}const btn=$("askAiBtn");btn.disabled=true;btn.textContent="Consultando IA…";$("agentStatus").textContent="CONSULTANDO";try{const sceneContext=objects.map(o=>o.id+" ("+o.type+") en x="+o.body.position.x.toFixed(2)+", y="+o.body.position.y.toFixed(2)+", z="+o.body.position.z.toFixed(2)+(o.type==="door"?", puerta "+(o.targetOpen?"abierta":"cerrada"):o.type==="button"||o.type==="lever"?", estado "+(o.state?"activado":"desactivado")+(o.links?.length?", conectado a "+o.links.join(", "):""):o.type==="vehicle"?", "+(o.driving?"en marcha":"detenido"):"")).join("; ")||"escena vacía";const prompt="Sos el planificador de acciones de QBIT AI Sandbox, un simulador 3D aislado. Convertí la solicitud del usuario en acciones para el mundo. Respondé SOLO JSON válido con forma {\"actions\":[...]}. Acciones permitidas: add_box, add_sphere, add_cylinder, add_cone, add_capsule, add_plank, add_ramp, add_wall, create_door, create_button, create_lever, create_vehicle, create_agent, move_agent, turn_agent, move_object, rotate_object, use_object, set_door, connect_objects, drive_vehicle, stop_vehicle, wait. Para crear objetos indicá x,y,z numéricos entre -20 y 20. Para move_agent indicá x,z. Para use_object indicá el id exacto. Para set_door indicá id y open true/false. Para connect_objects indicá source_id (botón o palanca) y target_id (puerta). Para drive_vehicle indicá id, dirección x,z y speed opcional entre 0 y 9; para stop_vehicle indicá id. Objetos existentes: "+sceneContext+". Máximo 20 acciones. No incluyas código, explicaciones ni acciones fuera de la lista. Si la solicitud no se puede representar, devolvé {\"actions\":[{\"type\":\"wait\"}]}. Solicitud: "+goal;const answer=await askParent(prompt);const actions=parseJson(answer);applyActions(actions);$("agentStatus").textContent="RESPUESTA RECIBIDA";log("La IA respondió mediante el conector QBIT.");}catch(e){$("agentStatus").textContent="SIN RESPUESTA";toast(e.message);log("Error de IA: "+e.message)}finally{btn.disabled=false;btn.textContent="◈ Enviar a la IA"}});
function updatePointerFromEvent(event){const rect=renderer.domElement.getBoundingClientRect();if(!rect.width||!rect.height)return;pointer.x=((event.clientX-rect.left)/rect.width)*2-1;pointer.y=-((event.clientY-rect.top)/rect.height)*2+1;raycaster.setFromCamera(pointer,camera)}
function pickItemAtPointer(){const roots=objects.map(o=>o.mesh);if(agent)roots.push(agent.mesh);const hits=raycaster.intersectObjects(roots,true);if(!hits.length)return null;let node=hits[0].object;while(node&&!node.userData.item)node=node.parent;return node?.userData.item||null}
const dragPlane=new THREE.Plane(new THREE.Vector3(0,1,0),0),dragPoint=new THREE.Vector3();let dragPlaneMode="xz";let dragState=null;const activeTouchPointers=new Map();let pinchState=null;
const canvas=renderer.domElement;canvas.style.touchAction="none";
function stopDragging(releaseCapture=true){if(!dragState)return;const id=dragState.pointerId;dragState=null;if(releaseCapture){try{if(canvas.hasPointerCapture?.(id))canvas.releasePointerCapture(id)}catch{}}canvas.style.cursor="grab"}
function updatePinchZoom(){if(activeTouchPointers.size<2||!pinchState)return;const pts=[...activeTouchPointers.values()];const dx=pts[0].x-pts[1].x,dy=pts[0].y-pts[1].y;const distance=Math.max(1,Math.hypot(dx,dy));const nextDistance=THREE.MathUtils.clamp(pinchState.cameraDistance*(pinchState.startDistance/distance),controls.minDistance,controls.maxDistance);const direction=new THREE.Vector3().subVectors(camera.position,controls.target).normalize();camera.position.copy(controls.target).addScaledVector(direction,nextDistance);camera.updateProjectionMatrix()}
canvas.addEventListener("pointerdown",event=>{if(event.pointerType==="touch"){activeTouchPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});if(activeTouchPointers.size>=2&&dragState){stopDragging(false);try{canvas.setPointerCapture(event.pointerId)}catch{}controls.enabled=false;const pts=[...activeTouchPointers.values()];const distance=Math.max(1,Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y));pinchState={startDistance:distance,cameraDistance:camera.position.distanceTo(controls.target)};event.preventDefault();event.stopImmediatePropagation();return}}
if(event.button!==0)return;updatePointerFromEvent(event);const item=pickItemAtPointer();if(!item){select(null);return}select(item);const normal=dragPlaneMode==="xy"?new THREE.Vector3(0,0,1):dragPlaneMode==="yz"?new THREE.Vector3(1,0,0):new THREE.Vector3(0,1,0);dragPlane.setFromNormalAndCoplanarPoint(normal,item.mesh.position);if(!raycaster.ray.intersectPlane(dragPlane,dragPoint))return;dragState={item,pointerId:event.pointerId,offset:new THREE.Vector3().subVectors(item.mesh.position,dragPoint)};controls.enabled=false;canvas.style.cursor="grabbing";try{canvas.setPointerCapture(event.pointerId)}catch{}event.preventDefault();event.stopImmediatePropagation()},true);
canvas.addEventListener("pointermove",event=>{if(event.pointerType==="touch"&&activeTouchPointers.has(event.pointerId)){activeTouchPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});if(pinchState){updatePinchZoom();event.preventDefault();return}}
if(!dragState||event.pointerId!==dragState.pointerId)return;updatePointerFromEvent(event);if(!raycaster.ray.intersectPlane(dragPlane,dragPoint))return;const body=dragState.item.body,x=dragPoint.x+dragState.offset.x,z=dragPoint.z+dragState.offset.z;body.position.set(x,dragPoint.y+dragState.offset.y,z);body.velocity.set(0,0,0);body.angularVelocity.set(0,0,0);body.aabbNeedsUpdate=true;body.wakeUp();if(body.type===CANNON.Body.STATIC)world.broadphase.dirty=true;dragState.item.mesh.position.copy(body.position);event.preventDefault()},true);
function finishPointer(event){if(event.pointerType==="touch"){activeTouchPointers.delete(event.pointerId);if(pinchState){if(activeTouchPointers.size<2){pinchState=null;controls.enabled=true}return}}
if(!dragState||event.pointerId!==dragState.pointerId)return;stopDragging();controls.enabled=true;refreshInspector()}
canvas.addEventListener("pointerup",finishPointer,true);canvas.addEventListener("pointercancel",finishPointer,true);canvas.addEventListener("lostpointercapture",finishPointer,true);
window.addEventListener("keydown",e=>{if(!selected||/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName||""))return;const key=e.key.toLowerCase();if(key==="q"||key==="e"){selected.mesh.rotation.y+=THREE.MathUtils.degToRad(key==="q"?-5:5);syncBodyTransform(selected);e.preventDefault()}else if(key==="r"||key==="f"){selected.mesh.position.y+=key==="r"?.1:-.1;syncBodyTransform(selected);e.preventDefault()}else if(["arrowup","arrowdown","arrowleft","arrowright"].includes(key)){const delta=e.shiftKey?.5:.05;if(key==="arrowup")selected.mesh.position.z-=delta;if(key==="arrowdown")selected.mesh.position.z+=delta;if(key==="arrowleft")selected.mesh.position.x-=delta;if(key==="arrowright")selected.mesh.position.x+=delta;syncBodyTransform(selected);e.preventDefault()}});
const clock=new THREE.Clock();function resize(){const w=viewport.clientWidth,h=viewport.clientHeight;if(!w||!h)return;camera.aspect=w/h;camera.updateProjectionMatrix();renderer.setSize(w,h,false)}new ResizeObserver(resize).observe(viewport);resize();
function animate(){requestAnimationFrame(animate);const dt=Math.min(clock.getDelta(),.04);if(!paused){updateInteractiveObjects(dt);world.step(1/60,dt,3);for(const o of objects){if(o.type==="door")continue;if(o.type==="vehicle"){o.mesh.position.set(o.body.position.x,o.body.position.y-.55,o.body.position.z);o.mesh.quaternion.copy(o.body.quaternion);}else if(o.type!=="lever"&&o.type!=="button"){o.mesh.position.copy(o.body.position);o.mesh.quaternion.copy(o.body.quaternion)}}if(agent){agent.mesh.position.copy(agent.body.position);agent.mesh.rotation.y=agent.heading}}controls.update();renderer.render(scene,camera)}animate();const loadingOverlay=$("viewport").querySelector(".loading");if(loadingOverlay)loadingOverlay.remove();renderer.domElement.style.cursor="grab";$("agentStatus").textContent="LISTO PARA CONECTAR";log("Mundo 3D iniciado. La simulación corre localmente.");updateCount();
