/**
 * Moviq — 3D WebGL Cinema Auditorium Engine (Three.js + CSS3DRenderer)
 * Optimized with InstancedMesh draw-call batching and adaptive mobile/tablet
 * GPU rendering so movie streaming stays fast and smooth on phones & tablets.
 */

const Cinema3D = {
    ROWS: ['A', 'B', 'C', 'D', 'E', 'F'],
    COLS: 10,

    threeLoadPromise: null,
    mounted: false,
    container: null,
    webglRenderer: null,
    cssRenderer: null,
    scene: null,
    cssScene: null,
    camera: null,
    screenCssObject: null,
    screenDomEl: null,
    animFrameId: null,
    resizeHandler: null,

    // Camera state
    targetPos: { x: 0.8, y: 3.98, z: 5.45 },
    currentPos: { x: 0.8, y: 3.98, z: 5.45 },
    targetLook: { x: 0, y: 4.55, z: -13.5 },
    currentLook: { x: 0, y: 4.55, z: -13.5 },
    yawOffset: 0,
    pitchOffset: 0,
    isDragging: false,
    lastPointer: { x: 0, y: 0 },
    lastRenderTime: 0,
    forceNextFrame: true,

    // Scene references
    screenLight: null,
    screenBounceLight: null,
    screenCeilingLight: null,
    seatAmbientLight: null,
    wallLights: [],
    seatLights: [],
    sconceMeshes: [],
    friendMeshesGroup: null,
    lightsOff: false,

    isCompactDevice() {
        return typeof window !== 'undefined' && window.innerWidth <= 1024;
    },

    ensureThreeLoaded() {
        if (window.THREE && window.THREE.CSS3DRenderer) {
            return Promise.resolve();
        }
        if (this.threeLoadPromise) return this.threeLoadPromise;

        const loadScript = (src) => new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = (e) => reject(e);
            document.head.appendChild(s);
        });

        this.threeLoadPromise = loadScript('https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js')
            .then(() => loadScript('https://cdn.jsdelivr.net/npm/three@0.147.0/examples/js/renderers/CSS3DRenderer.js'));

        return this.threeLoadPromise;
    },

    getSeatWorldCoords(seatId) {
        const rowChar = (seatId || 'C5').charAt(0).toUpperCase();
        const col = Math.min(10, Math.max(1, parseInt((seatId || 'C5').slice(1), 10) || 5));
        const rowIndex = Math.max(0, this.ROWS.indexOf(rowChar));

        const colPositions = [-5.3, -4.15, -3.0, -1.85, -0.75, 0.75, 1.85, 3.0, 4.15, 5.3];
        const x = colPositions[col - 1] ?? 0.75;
        const floorY = rowIndex * 0.56;
        const z = -5.2 + rowIndex * 2.15;

        return { rowChar, rowIndex, col, x, floorY, z };
    },

    async mount(viewportEl, screenWrapperEl, seatId, seatsMap = {}) {
        if (!viewportEl || !screenWrapperEl) return false;
        this.container = viewportEl;
        this.screenDomEl = screenWrapperEl;

        try {
            await this.ensureThreeLoaded();
        } catch (err) {
            console.warn('Three.js failed to load, falling back to CSS POV:', err);
            return false;
        }

        if (!this.mounted) {
            this.initScene();
            this.mounted = true;
        }

        this.setSeatCamera(seatId, true);
        this.updateFriends(seatsMap, seatId);
        this.handleResize();
        this.startLoop();
        return true;
    },

    initScene() {
        const THREE = window.THREE;
        const isCompact = this.isCompactDevice();
        const width = Math.max(320, this.container.clientWidth || 960);
        const height = Math.max(260, this.container.clientHeight || 580);

        this.scene = new THREE.Scene();
        this.scene.fog = new THREE.FogExp2(0x040407, 0.018);
        this.cssScene = new THREE.Scene();

        this.camera = new THREE.PerspectiveCamera(56, width / height, 0.1, 80);

        // 1. CSS3DRenderer Layer (bottom): renders live clickable movie iframe in exact 3D plane
        this.cssRenderer = new THREE.CSS3DRenderer();
        this.cssRenderer.setSize(width, height);
        this.cssRenderer.domElement.className = 'cinema3d-css-layer';
        this.cssRenderer.domElement.style.position = 'absolute';
        this.cssRenderer.domElement.style.inset = '0';
        this.cssRenderer.domElement.style.zIndex = '1';
        this.container.appendChild(this.cssRenderer.domElement);

        // 2. WebGLRenderer Layer (top, alpha cutout on screen)
        this.webglRenderer = new THREE.WebGLRenderer({
            antialias: !isCompact,
            alpha: true,
            powerPreference: 'high-performance'
        });
        this.webglRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isCompact ? 1.25 : 2));
        this.webglRenderer.setSize(width, height);
        this.webglRenderer.setClearColor(0x000000, 0);
        this.webglRenderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.webglRenderer.toneMappingExposure = 0.88;
        this.webglRenderer.domElement.className = 'cinema3d-webgl-layer';
        this.webglRenderer.domElement.style.position = 'absolute';
        this.webglRenderer.domElement.style.inset = '0';
        this.webglRenderer.domElement.style.zIndex = '2';
        this.webglRenderer.domElement.style.pointerEvents = 'none';
        this.container.appendChild(this.webglRenderer.domElement);

        // Mount DOM movie iframe as CSS3DObject at Screen Plane (0, 4.68, -13.5)
        this.screenDomEl.style.width = '1280px';
        this.screenDomEl.style.height = '720px';
        this.screenCssObject = new THREE.CSS3DObject(this.screenDomEl);
        this.screenCssObject.position.set(0, 4.68, -13.5);
        this.screenCssObject.scale.set(0.01083, 0.01083, 0.01083);
        this.cssScene.add(this.screenCssObject);

        // WebGL Transparent Depth-Cutout Mesh at exact same screen rectangle
        const cutoutGeo = new THREE.PlaneGeometry(13.86, 7.80);
        const cutoutMat = new THREE.ShaderMaterial({
            transparent: false,
            depthWrite: true,
            depthTest: true,
            blending: THREE.NoBlending,
            vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
            fragmentShader: 'void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, 0.0); }'
        });
        const screenCutout = new THREE.Mesh(cutoutGeo, cutoutMat);
        screenCutout.position.set(0, 4.68, -13.5);
        this.scene.add(screenCutout);

        this.wallLights = [];
        this.seatLights = [];
        this.sconceMeshes = [];

        this.buildTheaterArchitecture(isCompact);
        this.buildTheaterSeats(isCompact);
        this.buildLighting(isCompact);
        if (this.lightsOff) {
            this.setLightsOff(true);
        }

        this.friendMeshesGroup = new THREE.Group();
        this.scene.add(this.friendMeshesGroup);

        this.bindInteraction();
    },

    createWallWashTexture() {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 128;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createRadialGradient(32, 64, 2, 32, 64, 60);
        grad.addColorStop(0, 'rgba(255, 196, 120, 0.42)');
        grad.addColorStop(0.35, 'rgba(245, 158, 11, 0.16)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 64, 128);
        return new THREE.CanvasTexture(canvas);
    },

    buildTheaterArchitecture(isCompact) {
        const THREE = window.THREE;
        const dummy = new THREE.Object3D();

        const wallMat = new THREE.MeshStandardMaterial({ color: 0x0b0a0e, roughness: 0.96, metalness: 0.02 });
        const acousticPanelMat = new THREE.MeshStandardMaterial({ color: 0x131117, roughness: 0.92, metalness: 0.04 });
        const ribWoodMat = new THREE.MeshStandardMaterial({ color: 0x1b1518, roughness: 0.72, metalness: 0.08 });
        const ceilingMat = new THREE.MeshStandardMaterial({ color: 0x07070a, roughness: 0.96, metalness: 0.02 });
        const ceilingBeamMat = new THREE.MeshStandardMaterial({ color: 0x100e14, roughness: 0.88, metalness: 0.05 });
        const curtainMat = new THREE.MeshStandardMaterial({ color: 0x1c0810, roughness: 0.9, metalness: 0.04 });
        const darkFloorMat = new THREE.MeshStandardMaterial({ color: 0x060508, roughness: 0.96 });
        const frameMat = new THREE.MeshStandardMaterial({ color: 0x030305, roughness: 0.95 });

        // Matte black velvet screen surround
        const topWall = new THREE.Mesh(new THREE.BoxGeometry(19.0, 3.6, 0.45), frameMat);
        topWall.position.set(0, 10.38, -13.62);
        this.scene.add(topWall);

        const bottomWall = new THREE.Mesh(new THREE.BoxGeometry(19.0, 2.4, 0.45), frameMat);
        bottomWall.position.set(0, -0.42, -13.62);
        this.scene.add(bottomWall);

        const leftFrontPillar = new THREE.Mesh(new THREE.BoxGeometry(2.8, 13.0, 0.45), frameMat);
        leftFrontPillar.position.set(-8.33, 4.68, -13.62);
        this.scene.add(leftFrontPillar);

        const rightFrontPillar = new THREE.Mesh(new THREE.BoxGeometry(2.8, 13.0, 0.45), frameMat);
        rightFrontPillar.position.set(8.33, 4.68, -13.62);
        this.scene.add(rightFrontPillar);

        // Pleated Velvet Theater Curtains (Instanced)
        const pleatGeo = new THREE.CylinderGeometry(0.14, 0.14, 8.2, isCompact ? 8 : 12);
        const pleatInst = new THREE.InstancedMesh(pleatGeo, curtainMat, 12);
        let pIdx = 0;
        for (let i = 0; i < 6; i++) {
            dummy.position.set(-7.05 - i * 0.21, 4.68, -13.32 + (i % 2) * 0.04);
            dummy.rotation.set(0, 0, 0);
            dummy.updateMatrix();
            pleatInst.setMatrixAt(pIdx++, dummy.matrix);

            dummy.position.set(7.05 + i * 0.21, 4.68, -13.32 + (i % 2) * 0.04);
            dummy.updateMatrix();
            pleatInst.setMatrixAt(pIdx++, dummy.matrix);
        }
        pleatInst.instanceMatrix.needsUpdate = true;
        this.scene.add(pleatInst);

        // Stage Skirt
        const stageLip = new THREE.Mesh(new THREE.BoxGeometry(14.6, 0.35, 0.65), ribWoodMat);
        stageLip.position.set(0, 0.60, -13.25);
        this.scene.add(stageLip);

        // Left & Right Side Walls
        const leftWall = new THREE.Mesh(new THREE.PlaneGeometry(25, 13), wallMat);
        leftWall.position.set(-8.2, 4.8, -2.0);
        leftWall.rotation.y = Math.PI / 2;
        this.scene.add(leftWall);

        const rightWall = new THREE.Mesh(new THREE.PlaneGeometry(25, 13), wallMat);
        rightWall.position.set(8.2, 4.8, -2.0);
        rightWall.rotation.y = -Math.PI / 2;
        this.scene.add(rightWall);

        // Dado Rails
        const dadoGeo = new THREE.BoxGeometry(0.18, 0.14, 24.5);
        [-8.14, 8.14].forEach(wallX => {
            const dado = new THREE.Mesh(dadoGeo, ribWoodMat);
            dado.position.set(wallX, 2.0, -2.0);
            this.scene.add(dado);
        });

        // Instanced Acoustic Wall Panels & Fluted Ribs (2 draw calls instead of 72!)
        const bayCenters = [-10.5, -7.2, -3.9, -0.6, 2.7, 6.0];
        const bayInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.14, 5.4, 2.5), acousticPanelMat, 12);
        const ribOffsets = isCompact ? [-0.75, 0, 0.75] : [-0.85, -0.42, 0, 0.42, 0.85];
        const ribInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.18, 6.2, 0.12), ribWoodMat, 12 * ribOffsets.length);

        let bayIdx = 0;
        let ribIdx = 0;
        bayCenters.forEach(zCenter => {
            [-8.13, 8.13].forEach(wallX => {
                dummy.position.set(wallX, 4.9, zCenter);
                dummy.rotation.set(0, 0, 0);
                dummy.updateMatrix();
                bayInst.setMatrixAt(bayIdx++, dummy.matrix);

                ribOffsets.forEach(dz => {
                    dummy.position.set(wallX > 0 ? wallX - 0.04 : wallX + 0.04, 4.9, zCenter + dz);
                    dummy.updateMatrix();
                    ribInst.setMatrixAt(ribIdx++, dummy.matrix);
                });
            });
        });
        bayInst.instanceMatrix.needsUpdate = true;
        ribInst.instanceMatrix.needsUpdate = true;
        this.scene.add(bayInst);
        this.scene.add(ribInst);

        // Instanced Architectural Pilasters & Warm Sconces
        const pilasterZ = [-8.85, -5.55, -2.25, 1.05, 4.35];
        const pilasterInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.28, 10.5, 0.42), ribWoodMat, 10);
        const sconceBodyMat = new THREE.MeshStandardMaterial({ color: 0x16141a, roughness: 0.45, metalness: 0.55 });
        const sconceGlowMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24 });
        const washTex = this.createWallWashTexture();
        const washMat = new THREE.MeshBasicMaterial({
            map: washTex,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending
        });

        let pilIdx = 0;
        pilasterZ.forEach((zPos, idx) => {
            [-8.08, 8.08].forEach(wallX => {
                const isRight = wallX > 0;
                dummy.position.set(wallX, 4.8, zPos);
                dummy.rotation.set(0, 0, 0);
                dummy.updateMatrix();
                pilasterInst.setMatrixAt(pilIdx++, dummy.matrix);

                const housing = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 0.22), sconceBodyMat);
                housing.position.set(isRight ? wallX - 0.16 : wallX + 0.16, 4.65, zPos);
                this.scene.add(housing);

                const diffuser = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.58, 0.14), sconceGlowMat);
                diffuser.position.set(isRight ? wallX - 0.18 : wallX + 0.18, 4.65, zPos);
                this.scene.add(diffuser);
                this.sconceMeshes.push(diffuser);

                const wash = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 3.2), washMat);
                wash.position.set(isRight ? wallX - 0.12 : wallX + 0.12, 4.65, zPos);
                wash.rotation.y = isRight ? -Math.PI / 2 : Math.PI / 2;
                this.scene.add(wash);
                this.sconceMeshes.push(wash);

                // Skip extra per-sconce PointLights on mobile/tablet to keep fragment shaders fast
                if (!isCompact && idx % 2 === 0) {
                    const pLight = new THREE.PointLight(0xf59e0b, 0.24, 5.2, 1.8);
                    pLight.position.set(isRight ? wallX - 0.55 : wallX + 0.55, 4.65, zPos);
                    this.scene.add(pLight);
                    this.wallLights.push(pLight);
                }
            });
        });
        pilasterInst.instanceMatrix.needsUpdate = true;
        this.scene.add(pilasterInst);

        // Ceiling & Acoustic Baffles
        const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(18.5, 25), ceilingMat);
        ceiling.position.set(0, 9.3, -2.0);
        ceiling.rotation.x = Math.PI / 2 + 0.035;
        this.scene.add(ceiling);

        const beamGeo = new THREE.BoxGeometry(16.6, 0.26, 0.45);
        [-10.5, -6.5, -2.5, 1.5, 5.5].forEach(zPos => {
            const beam = new THREE.Mesh(beamGeo, ceilingBeamMat);
            beam.position.set(0, 9.05 + (zPos + 10) * 0.015, zPos);
            this.scene.add(beam);
        });

        // Main Floor
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(18.5, 25), darkFloorMat);
        floor.position.set(0, -0.5, -2.0);
        floor.rotation.x = -Math.PI / 2;
        this.scene.add(floor);

        // Framed 3D Glowing Green EXIT Sign
        const exitHousing = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.42, 0.94), sconceBodyMat);
        exitHousing.position.set(-8.12, 2.55, -11.4);
        this.scene.add(exitHousing);

        const exitCanvas = document.createElement('canvas');
        exitCanvas.width = 160;
        exitCanvas.height = 64;
        const ctx = exitCanvas.getContext('2d');
        ctx.fillStyle = '#04140a';
        ctx.fillRect(0, 0, 160, 64);
        ctx.strokeStyle = '#22c55e';
        ctx.lineWidth = 4;
        ctx.strokeRect(4, 4, 152, 56);
        ctx.fillStyle = '#4ade80';
        ctx.font = 'bold 34px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('EXIT', 80, 34);

        const exitSign = new THREE.Mesh(
            new THREE.PlaneGeometry(0.84, 0.33),
            new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(exitCanvas) })
        );
        exitSign.position.set(-8.05, 2.55, -11.4);
        exitSign.rotation.y = Math.PI / 2;
        this.scene.add(exitSign);

        if (!isCompact) {
            const exitGlow = new THREE.PointLight(0x22c55e, 0.35, 3.0);
            exitGlow.position.set(-7.65, 2.55, -11.4);
            this.scene.add(exitGlow);
        }
    },

    createSmoothBackrestGeometry(bevelSegments = 4) {
        const THREE = window.THREE;
        const w = 0.43;
        const h = 0.88;
        const r = 0.14;
        const shape = new THREE.Shape();
        shape.moveTo(-w + 0.04, 0);
        shape.lineTo(w - 0.04, 0);
        shape.quadraticCurveTo(w, 0, w, 0.08);
        shape.lineTo(w, h - r);
        shape.quadraticCurveTo(w, h, w - r, h);
        shape.lineTo(-w + r, h);
        shape.quadraticCurveTo(-w, h, -w, h - r);
        shape.lineTo(-w, 0.08);
        shape.quadraticCurveTo(-w, 0, -w + 0.04, 0);

        const geo = new THREE.ExtrudeGeometry(shape, {
            depth: 0.12,
            bevelEnabled: true,
            bevelSegments,
            steps: 1,
            bevelSize: 0.035,
            bevelThickness: 0.035
        });
        geo.center();
        return geo;
    },

    buildTheaterSeats(isCompact) {
        const THREE = window.THREE;
        const dummy = new THREE.Object3D();

        const leatherMat = new THREE.MeshStandardMaterial({ color: 0x1a1315, roughness: 0.62, metalness: 0.05 });
        const headrestMat = new THREE.MeshStandardMaterial({ color: 0x21171a, roughness: 0.56, metalness: 0.06 });
        const cushionMat = new THREE.MeshStandardMaterial({ color: 0x130e10, roughness: 0.72, metalness: 0.03 });
        const armMat = new THREE.MeshStandardMaterial({ color: 0x161114, roughness: 0.55, metalness: 0.08 });
        const cupMat = new THREE.MeshStandardMaterial({ color: 0x08080a, roughness: 0.3, metalness: 0.5 });
        const riserMat = new THREE.MeshStandardMaterial({ color: 0x09080b, roughness: 0.94 });
        const stepLedMat = new THREE.MeshBasicMaterial({ color: 0xfde68a });

        const segs = isCompact ? 10 : 16;
        const backrestGeo = this.createSmoothBackrestGeometry(isCompact ? 2 : 4);
        const headrestGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.72, segs);
        headrestGeo.rotateZ(Math.PI / 2);

        const seatPadGeo = new THREE.CylinderGeometry(0.44, 0.42, 0.16, segs);
        seatPadGeo.scale(1.0, 1.0, 0.78);

        const armGeo = new THREE.CylinderGeometry(0.055, 0.055, 0.58, isCompact ? 8 : 12);
        armGeo.rotateX(Math.PI / 2);

        const cupGeo = new THREE.CylinderGeometry(0.042, 0.038, 0.04, isCompact ? 8 : 12);
        const riserGeo = new THREE.BoxGeometry(16.2, 0.56, 2.15);
        const stepLedGeo = new THREE.BoxGeometry(0.04, 0.025, 1.85);

        // InstancedMesh batching: 60 seats in just 5 draw calls!
        const totalSeats = this.ROWS.length * this.COLS;
        const backInst = new THREE.InstancedMesh(backrestGeo, leatherMat, totalSeats);
        const headInst = new THREE.InstancedMesh(headrestGeo, headrestMat, totalSeats);
        const padInst = new THREE.InstancedMesh(seatPadGeo, cushionMat, totalSeats);
        const armInst = new THREE.InstancedMesh(armGeo, armMat, totalSeats * 2);
        const cupInst = new THREE.InstancedMesh(cupGeo, cupMat, totalSeats * 2);

        let seatIdx = 0;
        let armIdx = 0;

        this.ROWS.forEach((rowChar, rowIndex) => {
            const floorY = rowIndex * 0.56;
            const z = -5.2 + rowIndex * 2.15;

            if (rowIndex > 0) {
                const riser = new THREE.Mesh(riserGeo, riserMat);
                riser.position.set(0, floorY - 0.28, z + 0.1);
                this.scene.add(riser);
            }

            [-0.17, 0.17].forEach(aisleX => {
                const led = new THREE.Mesh(stepLedGeo, stepLedMat);
                led.position.set(aisleX, floorY + 0.015, z);
                this.scene.add(led);
            });

            for (let col = 1; col <= this.COLS; col++) {
                const coords = this.getSeatWorldCoords(`${rowChar}${col}`);

                dummy.position.set(coords.x, floorY + 0.78, coords.z + 0.22);
                dummy.rotation.set(-0.1, 0, 0);
                dummy.updateMatrix();
                backInst.setMatrixAt(seatIdx, dummy.matrix);

                dummy.position.set(coords.x, floorY + 1.24, coords.z + 0.16);
                dummy.rotation.set(0, 0, 0);
                dummy.updateMatrix();
                headInst.setMatrixAt(seatIdx, dummy.matrix);

                dummy.position.set(coords.x, floorY + 0.34, coords.z - 0.06);
                dummy.updateMatrix();
                padInst.setMatrixAt(seatIdx, dummy.matrix);

                [-0.47, 0.47].forEach(armOffset => {
                    dummy.position.set(coords.x + armOffset, floorY + 0.61, coords.z - 0.03);
                    dummy.updateMatrix();
                    armInst.setMatrixAt(armIdx, dummy.matrix);

                    dummy.position.set(coords.x + armOffset, floorY + 0.65, coords.z - 0.24);
                    dummy.updateMatrix();
                    cupInst.setMatrixAt(armIdx, dummy.matrix);
                    armIdx++;
                });

                seatIdx++;
            }
        });

        [backInst, headInst, padInst, armInst, cupInst].forEach(inst => {
            inst.instanceMatrix.needsUpdate = true;
            this.scene.add(inst);
        });
    },

    buildLighting(isCompact) {
        const THREE = window.THREE;

        const ambient = new THREE.AmbientLight(0x16141a, isCompact ? 0.34 : 0.28);
        this.scene.add(ambient);

        // Warm overhead house fill over the seating area (toggled via Lights button)
        this.seatAmbientLight = new THREE.HemisphereLight(0xffe8c2, 0x18131c, 0.72);
        this.scene.add(this.seatAmbientLight);

        const houseFixtureMat = new THREE.MeshBasicMaterial({ color: 0xfde68a });
        const houseTrimMat = new THREE.MeshStandardMaterial({ color: 0x16141a, roughness: 0.45, metalness: 0.55 });
        const seatHouseCoords = isCompact
            ? [{ x: 0, z: 0.4, intensity: 0.92 }]
            : [
                { x: -2.4, z: -2.0, intensity: 0.78 },
                { x: 2.4, z: -2.0, intensity: 0.78 },
                { x: 0, z: 3.4, intensity: 0.88 }
            ];

        seatHouseCoords.forEach(pos => {
            const trim = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.24, 0.08, 12), houseTrimMat);
            trim.position.set(pos.x, 8.92, pos.z);
            this.scene.add(trim);

            const bulb = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.04, 12), houseFixtureMat);
            bulb.position.set(pos.x, 8.88, pos.z);
            this.scene.add(bulb);
            this.sconceMeshes.push(bulb);

            const downLight = new THREE.PointLight(0xffdca8, pos.intensity, 18, 1.45);
            downLight.position.set(pos.x, 6.2, pos.z);
            this.scene.add(downLight);
            this.seatLights.push({ light: downLight, onIntensity: pos.intensity });
        });

        this.screenLight = new THREE.SpotLight(0xdbeafe, 1.15, 32, Math.PI * 0.56, 0.85, 1.45);
        this.screenLight.position.set(0, 4.6, -12.7);
        this.screenLight.target.position.set(0, 2.2, 3.5);
        this.scene.add(this.screenLight);
        this.scene.add(this.screenLight.target);

        this.screenBounceLight = new THREE.PointLight(0xfde68a, 0.65, 20, 1.7);
        this.screenBounceLight.position.set(0, 4.8, -10.8);
        this.scene.add(this.screenBounceLight);

        if (!isCompact) {
            this.screenCeilingLight = new THREE.PointLight(0x93c5fd, 0.35, 15, 1.8);
            this.screenCeilingLight.position.set(0, 7.6, -11.5);
            this.scene.add(this.screenCeilingLight);
        }
    },

    setSeatCamera(seatId, immediate = false) {
        const c = this.getSeatWorldCoords(seatId);
        this.targetPos = { x: c.x, y: c.floorY + 1.28, z: c.z + 0.04 };
        this.targetLook = { x: 0, y: 4.55, z: -13.5 };
        this.yawOffset = 0;
        this.pitchOffset = 0;
        this.forceNextFrame = true;

        if (immediate) {
            this.currentPos = { ...this.targetPos };
            this.currentLook = { ...this.targetLook };
        }
    },

    recenterCamera() {
        this.yawOffset = 0;
        this.pitchOffset = 0;
        this.forceNextFrame = true;
    },

    setFocusScreen(isFocus, seatId) {
        if (isFocus) {
            this.targetPos = { x: 0, y: 4.68, z: -4.55 };
            this.targetLook = { x: 0, y: 4.68, z: -13.5 };
            this.yawOffset = 0;
            this.pitchOffset = 0;
            this.forceNextFrame = true;
        } else {
            this.setSeatCamera(seatId, false);
        }
    },

    setLightsOff(isOff) {
        this.lightsOff = !!isOff;
        if (this.seatAmbientLight) {
            this.seatAmbientLight.intensity = isOff ? 0.06 : 0.72;
        }
        this.seatLights.forEach(item => {
            if (item && item.light) {
                item.light.intensity = isOff ? 0 : item.onIntensity;
            }
        });
        this.wallLights.forEach(l => {
            l.intensity = isOff ? 0.02 : 0.24;
        });
        this.sconceMeshes.forEach(m => {
            m.visible = !isOff;
        });
        this.forceNextFrame = true;
    },

    updateFriends(seatsMap = {}, mySeatId = '') {
        if (!this.friendMeshesGroup || !window.THREE) return;
        const THREE = window.THREE;

        while (this.friendMeshesGroup.children.length > 0) {
            this.friendMeshesGroup.remove(this.friendMeshesGroup.children[0]);
        }

        Object.entries(seatsMap).forEach(([sId, info]) => {
            if (!info || sId === mySeatId) return;
            const c = this.getSeatWorldCoords(sId);

            const viewer = new THREE.Group();
            viewer.position.set(c.x, c.floorY, c.z);

            const colorHex = new THREE.Color(info.avatarColor || '#00f2fe');
            const bodyMat = new THREE.MeshStandardMaterial({ color: 0x11131c, roughness: 0.78 });
            const accentMat = new THREE.MeshStandardMaterial({
                color: colorHex,
                roughness: 0.5,
                emissive: colorHex,
                emissiveIntensity: 0.14
            });

            const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 0.54, 10), bodyMat);
            torso.scale.set(1.15, 1.0, 0.7);
            torso.position.set(0, 0.72, 0.02);
            viewer.add(torso);

            const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 12), accentMat);
            head.position.set(0, 1.15, 0.0);
            viewer.add(head);

            const labelCanvas = document.createElement('canvas');
            labelCanvas.width = 256;
            labelCanvas.height = 64;
            const ctx = labelCanvas.getContext('2d');
            ctx.fillStyle = 'rgba(6, 8, 15, 0.82)';
            if (ctx.roundRect) {
                ctx.beginPath();
                ctx.roundRect(16, 10, 224, 44, 22);
                ctx.fill();
                ctx.strokeStyle = info.avatarColor || '#00f2fe';
                ctx.lineWidth = 3;
                ctx.stroke();
            } else {
                ctx.fillRect(16, 10, 224, 44);
                ctx.strokeStyle = info.avatarColor || '#00f2fe';
                ctx.lineWidth = 3;
                ctx.strokeRect(16, 10, 224, 44);
            }
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 24px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText((info.name || 'Friend').slice(0, 14), 128, 33);

            const spriteMat = new THREE.SpriteMaterial({
                map: new THREE.CanvasTexture(labelCanvas),
                transparent: true,
                depthTest: true
            });
            const sprite = new THREE.Sprite(spriteMat);
            sprite.position.set(0, 1.52, 0.0);
            sprite.scale.set(0.95, 0.24, 1);
            viewer.add(sprite);

            this.friendMeshesGroup.add(viewer);
        });
        this.forceNextFrame = true;
    },

    bindInteraction() {
        const el = this.container;
        if (!el || el.dataset.cinema3dBound === 'true') return;
        el.dataset.cinema3dBound = 'true';

        const onDown = (clientX, clientY, target) => {
            if (target && (target.closest('button') || target.closest('.cinema-hud-bar') || target.closest('iframe'))) {
                return;
            }
            this.isDragging = true;
            this.lastPointer = { x: clientX, y: clientY };
            this.forceNextFrame = true;
        };

        const onMove = (clientX, clientY) => {
            if (!this.isDragging) return;
            const dx = clientX - this.lastPointer.x;
            const dy = clientY - this.lastPointer.y;
            this.lastPointer = { x: clientX, y: clientY };

            this.yawOffset = Math.max(-0.48, Math.min(0.48, this.yawOffset - dx * 0.0032));
            this.pitchOffset = Math.max(-0.28, Math.min(0.28, this.pitchOffset - dy * 0.0024));
            this.forceNextFrame = true;
        };

        const onUp = () => {
            this.isDragging = false;
        };

        el.addEventListener('mousedown', (e) => onDown(e.clientX, e.clientY, e.target));
        window.addEventListener('mousemove', (e) => onMove(e.clientX, e.clientY));
        window.addEventListener('mouseup', onUp);

        el.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1) {
                onDown(e.touches[0].clientX, e.touches[0].clientY, e.target);
            }
        }, { passive: true });
        window.addEventListener('touchmove', (e) => {
            if (this.isDragging && e.touches.length === 1) {
                onMove(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: true });
        window.addEventListener('touchend', onUp);

        el.addEventListener('dblclick', (e) => {
            if (!e.target.closest('iframe') && !e.target.closest('button')) {
                this.recenterCamera();
            }
        });

        this.resizeHandler = () => this.handleResize();
        window.addEventListener('resize', this.resizeHandler, { passive: true });
    },

    handleResize() {
        if (!this.mounted || !this.container || !this.camera || !this.webglRenderer || !this.cssRenderer) return;
        const THREE = window.THREE;
        const w = Math.max(280, this.container.clientWidth);
        const h = Math.max(240, this.container.clientHeight);
        const aspect = w / h;
        this.camera.aspect = aspect;

        // Maintain full-screen horizontal framing on portrait mobile, tablet, and widescreen desktop
        const targetHFovDeg = aspect < 1 ? 72 : 82;
        const hFovRad = THREE.MathUtils.degToRad(targetHFovDeg);
        const vFovRad = 2 * Math.atan(Math.tan(hFovRad / 2) / Math.max(0.58, aspect));
        this.camera.fov = Math.min(84, Math.max(52, THREE.MathUtils.radToDeg(vFovRad)));

        this.camera.updateProjectionMatrix();
        this.webglRenderer.setSize(w, h);
        this.cssRenderer.setSize(w, h);
        this.forceNextFrame = true;
    },

    startLoop() {
        if (this.animFrameId) return;
        const tick = (now) => {
            if (!this.mounted) return;
            this.animFrameId = requestAnimationFrame(tick);

            if (document.hidden) return;

            const isCompact = this.isCompactDevice();
            const lookTargetX = this.targetLook.x + Math.sin(this.yawOffset) * 14;
            const lookTargetY = this.targetLook.y + Math.sin(this.pitchOffset) * 9;
            const lookTargetZ = this.targetLook.z;

            const posDelta = Math.abs(this.targetPos.x - this.currentPos.x) +
                Math.abs(this.targetPos.y - this.currentPos.y) +
                Math.abs(this.targetPos.z - this.currentPos.z);
            const lookDelta = Math.abs(lookTargetX - this.currentLook.x) +
                Math.abs(lookTargetY - this.currentLook.y) +
                Math.abs(lookTargetZ - this.currentLook.z);
            const isSettled = posDelta < 0.004 && lookDelta < 0.01 && !this.isDragging;

            // On mobile/tablet, throttle idle WebGL redraws to ~8fps so video decoding stays silky smooth
            if (isCompact && isSettled && !this.forceNextFrame && (now - this.lastRenderTime < 125)) {
                return;
            }
            this.forceNextFrame = false;
            this.lastRenderTime = now;

            const lerp = 0.09;
            this.currentPos.x += (this.targetPos.x - this.currentPos.x) * lerp;
            this.currentPos.y += (this.targetPos.y - this.currentPos.y) * lerp;
            this.currentPos.z += (this.targetPos.z - this.currentPos.z) * lerp;

            this.currentLook.x += (lookTargetX - this.currentLook.x) * 0.14;
            this.currentLook.y += (lookTargetY - this.currentLook.y) * 0.14;
            this.currentLook.z += (lookTargetZ - this.currentLook.z) * 0.14;

            this.camera.position.set(this.currentPos.x, this.currentPos.y, this.currentPos.z);
            this.camera.lookAt(this.currentLook.x, this.currentLook.y, this.currentLook.z);

            if (this.screenBounceLight && this.screenLight) {
                const t = now * 0.0018;
                const pulse = 1 + Math.sin(t) * 0.06 + Math.sin(t * 2.7) * 0.03;
                this.screenLight.intensity = (this.lightsOff ? 1.25 : 1.08) * pulse;
                this.screenBounceLight.intensity = (this.lightsOff ? 0.72 : 0.60) * pulse;
                if (this.screenCeilingLight) {
                    this.screenCeilingLight.intensity = (this.lightsOff ? 0.40 : 0.32) * pulse;
                }
            }

            this.webglRenderer.render(this.scene, this.camera);
            this.cssRenderer.render(this.cssScene, this.camera);
        };
        this.animFrameId = requestAnimationFrame(tick);
    },

    stopLoop() {
        if (this.animFrameId) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
        }
    }
};

window.Cinema3D = Cinema3D;
