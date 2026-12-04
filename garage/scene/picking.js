import {
    Texture, RenderTarget, RenderPassPicker, Color, Vec3,
    PIXELFORMAT_R16U, PIXELFORMAT_RGBA8, FILTER_NEAREST, ADDRESS_CLAMP_TO_EDGE
} from './index.js';

const colorHook = `
#ifdef GSPLAT_UNIFIED_ID
    uniform highp usampler2D garageOwners;
    uniform vec3 garageSelection;

    vec3 ownerColor(float owner) {
        float hue = fract(owner * 0.61803398875 + 0.19);
        vec3 ramp = abs(fract(hue + vec3(0., 0.6667, 0.3333)) * 6. - 3.);
        return mix(vec3(0.10), vec3(1.0), clamp(ramp - 1.0, 0., 1.));
    }
#endif
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
void modifySplatColor(vec3 center, inout vec4 color) {
    #if defined(GSPLAT_UNIFIED_ID) && !defined(PICK_PASS)
        if (dot(garageSelection, vec3(1.0)) == 0.0) return;
        uint taggedRow = loadPcId().r;
        if (taggedRow == 0u) return;
        uint row = taggedRow - 1u;
        uint width = uint(textureSize(garageOwners, 0).x);
        uint owner = texelFetch(garageOwners, ivec2(row % width, row / width), 0).r;
        if (owner == 0u) return;
        if (float(owner) == garageSelection.z) {
            color.rgb = mix(color.rgb, vec3(0.10, 0.88, 1.0), 0.76);
        } else if (float(owner) == garageSelection.y) {
            color.rgb = mix(color.rgb, vec3(1.0, 0.62, 0.11), 0.76);
        } else if (garageSelection.x > 0.5) {
            color.rgb = mix(color.rgb, ownerColor(float(owner)), 0.69);
        }
    #endif
}`;

/** Take an original source row from the native sorted splat render, then read its reviewed owner. */
export async function createGaragePicker(viewer, owners) {
    const { app, state, events, camera, settings } = viewer.global;
    const device = app.graphicsDevice;
    if (!device.isWebGL2) throw Error('Garage annotations require WebGL 2.');
    if (!state.loaded) await new Promise(resolve => events.once('firstFrame', resolve));
    const splats = app.root.findByName('gsplat').gsplat;
    if (!(owners instanceof Uint16Array) || owners.length !== splats.resource.numSplats || owners.length >= 0xffffff) {
        throw Error('Splat ownership and the loaded capture have different row counts.');
    }

    const width = Math.min(4096, device.maxTextureSize);
    const textureOptions = { mipmaps: false, minFilter: FILTER_NEAREST, magFilter: FILTER_NEAREST,
        addressU: ADDRESS_CLAMP_TO_EDGE, addressV: ADDRESS_CLAMP_TO_EDGE };
    const ownerMap = new Texture(device, { ...textureOptions, name:'garage-original-row-owners',
        format:PIXELFORMAT_R16U, width, height:Math.ceil(owners.length / width) });
    ownerMap.lock().set(owners);
    ownerMap.unlock();

    const sceneSplats = app.scene.gsplat;
    sceneSplats.enableIds = true;
    const material = sceneSplats.material;
    const selection = new Float32Array(3);
    material.setParameter('garageOwners', ownerMap);
    material.setParameter('garageSelection', selection);
    material.shaderChunks.glsl.set('gsplatModifyVS', colorHook);
    material.update();
    app.renderNextFrame = true;

    let texture, target, pass, cachedPixels, destroyed = false, cachedView, cachedProjection, lastWidth, lastHeight;
    const pendingPick = device.scope.resolve('garageOwnerPass');
    const worldLayer = app.scene.layers.getLayerByName('World');
    const inFlight = new Set();
    const identical = (a,b) => a && a.every((value,index) => value === b[index]);
    const prepare = () => {
        const ratio = Math.min(1, 1280 / Math.max(device.width, device.height));
        const w = Math.max(1, Math.round(device.width * ratio));
        const h = Math.max(1, Math.round(device.height * ratio));
        const view = camera.camera.viewMatrix.data, projection = camera.camera.projectionMatrix.data;
        if (w === lastWidth && h === lastHeight && identical(cachedView, view) && identical(cachedProjection, projection)) return;
        if (!target) {
            texture = new Texture(device, {...textureOptions, name:'garage-raster-row-ids', format:PIXELFORMAT_RGBA8, width:w, height:h});
            target = new RenderTarget({colorBuffer:texture,depth:false});
            pass = new RenderPassPicker(device, app.renderer);
        } else if (w !== lastWidth || h !== lastHeight) {
            target.resize(w,h);
        }
        pendingPick.setValue(1);
        try {
            pass.init(target);
            pass.setClearColor(new Color(0,0,0,0));
            pass.update(camera.camera,app.scene,[worldLayer],new Map(),false);
            pass.render();
        } finally {
            pendingPick.setValue(0);
        }
        cachedPixels=null; lastWidth=w; lastHeight=h;
        cachedView=new Float32Array(view); cachedProjection=new Float32Array(projection);
    };
    const pickOwner = async (x,y) => {
        if (destroyed || x<0 || x>=1 || y<0 || y>=1 || !Number.isFinite(x+y)) return 0;
        prepare();
        const px = Math.floor(x * lastWidth), py = lastHeight - 1 - Math.floor(y * lastHeight);
        const radius = 3;
        const left = Math.max(0, px-radius), bottom = Math.max(0, py-radius);
        const width = Math.min(lastWidth-1, px+radius) - left + 1;
        const height = Math.min(lastHeight-1, py+radius) - bottom + 1;
        // One bounded readback per camera pose. Later hover and tap samples
        // are local CPU lookups, even on high-density displays.
        // WebGL queues the pixel copy to a dedicated pack buffer immediately.
        // Bind both the pose's row stride and its readback promise before the
        // first await. A later hover or camera move cannot replace this sample.
        const stride = lastWidth;
        if (!cachedPixels) {
            const readback = texture.read(0, 0, stride, lastHeight, {renderTarget:target, immediate:true});
            cachedPixels = readback;
            inFlight.add(readback);
            readback.then(() => inFlight.delete(readback), () => {
                inFlight.delete(readback);
                if (cachedPixels === readback) cachedPixels = null;
            });
        }
        const rgba = await cachedPixels;
        // Vote over a tiny screen footprint to resolve overlapping, partially
        // transparent splats. Unknown rows participate and can win the vote.
        const weights = new Map();
        for (let iy=0; iy<height; iy++) {
            for (let ix=0; ix<width; ix++) {
                const offset = 4 * ((bottom + iy) * stride + left + ix);
                const row = rgba[offset] + (rgba[offset+1] << 8) + (rgba[offset+2] << 16) - 1;
                const owner = owners[row] || 0;
                const dx = left+ix-px, dy = bottom+iy-py;
                const weight = Math.exp(-(dx*dx + dy*dy)/8);
                weights.set(owner, (weights.get(owner) || 0) + weight);
            }
        }
        let best = 0;
        for (const [owner, weight] of weights) {
            if (weight > (weights.get(best) || 0)) best = owner;
        }
        return best;
    };
    const focus = anchor => {
        if (!anchor?.camera?.initial) return;
        events.fire('annotation.activate', anchor);
        app.renderNextFrame=true;
    };
    // The initial ID attachment is filled by the unified renderer on its next pass.
    await new Promise(resolve => { app.once('frameend',resolve); app.renderNextFrame=true; });

    return {
        pick: pickOwner,
        display({labels=false, selected=0, hovered=0}={}) {
            if (selection[0]===Number(labels) && selection[1]===selected && selection[2]===hovered) return;
            selection.set([Number(labels),selected,hovered]);
            app.renderNextFrame=true;
        },
        focus,
        reset() {focus({camera:settings.cameras[0]});},
        project(position) {
            const point=new Vec3(...position);
            const s=camera.camera.worldToScreen(point);
            const rect=device.canvas.getBoundingClientRect();
            const forward=camera.forward;
            const origin=camera.getPosition();
            const depth=(point.x-origin.x)*forward.x + (point.y-origin.y)*forward.y + (point.z-origin.z)*forward.z;
            const visible=depth>0 && s.x>=0 && s.y>=0 && s.x<rect.width && s.y<rect.height;
            return {x:s.x,y:s.y,visible};
        },
        destroy() {
            destroyed=true;
            material.shaderChunks.glsl.delete('gsplatModifyVS');
            material.deleteParameter('garageSelection');
            material.deleteParameter('garageOwners');
            material.update();
            sceneSplats.enableIds=false;
            Promise.allSettled(inFlight).then(()=>{pass?.destroy();target?.destroy();texture?.destroy();ownerMap.destroy();});
        }
    };
}
