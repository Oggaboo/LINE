// @ts-nocheck
/**
 * Tiled navmesh generation, vendored from @recast-navigation/generators 0.44.0 (MIT License,
 * Copyright (c) Isaac Mason; https://github.com/isaac-mason/recast-navigation-js).
 *
 * Changed for CROWDLINE: an optional markAreas hook runs on each tile's compact heightfield
 * after erosion (where Recast's convex-volume area marking belongs), and polygons keep their
 * area ids: area 0 (plain walkable) gets flag 1, other areas get flag 1 | (area << 1), so
 * route filters can tell them apart. Search for 'CROWDLINE' for the changes.
 */
import { vec3, recastConfigDefaults, Raw, NavMesh, RecastBuildContext, VerticesArray, TrianglesArray, createRcConfig, calcGridSize, allocHeightfield, createHeightfield, TriangleAreasArray, markWalkableTriangles, rasterizeTriangles, filterLowHangingWalkableObstacles, filterLedgeSpans, filterWalkableLowHeightSpans, allocCompactHeightfield, buildCompactHeightfield, freeHeightfield, erodeWalkableArea, buildDistanceField, buildRegions, allocContourSet, buildContours, Recast, allocPolyMesh, buildPolyMesh, allocPolyMeshDetail, buildPolyMeshDetail, freeCompactHeightfield, freeContourSet, NavMeshCreateParams, createNavMeshData, freePolyMesh, freePolyMeshDetail, TileCacheMeshProcess, TileCache, DetourTileCacheParams, NavMeshParams, RecastChunkyTriMesh, statusFailed, cloneRcConfig, ChunkIdsArray, allocHeightfieldLayerSet, buildHeightfieldLayers, TileCacheData, Detour, getHeightfieldLayerHeights, getHeightfieldLayerAreas, getHeightfieldLayerCons, buildTileCacheLayer, freeHeightfieldLayerSet, statusToReadableString } from '@recast-navigation/core';
const getBoundingBox = (positions, indices) => {
  const bbMin = {
    x: Infinity,
    y: Infinity,
    z: Infinity
  };
  const bbMax = {
    x: -Infinity,
    y: -Infinity,
    z: -Infinity
  };
  for (let i = 0; i < indices.length; i++) {
    const ind = indices[i];
    const x = positions[ind * 3];
    const y = positions[ind * 3 + 1];
    const z = positions[ind * 3 + 2];
    bbMin.x = Math.min(bbMin.x, x);
    bbMin.y = Math.min(bbMin.y, y);
    bbMin.z = Math.min(bbMin.z, z);
    bbMax.x = Math.max(bbMax.x, x);
    bbMax.y = Math.max(bbMax.y, y);
    bbMax.z = Math.max(bbMax.z, z);
  }
  return {
    bbMin: vec3.toArray(bbMin),
    bbMax: vec3.toArray(bbMax)
  };
};
const dtIlog2 = v => {
  let r = 0;
  let shift = 0;
  r = Number(v > 0xffff) << 4;
  v >>= r;
  shift = Number(v > 0xff) << 3;
  v >>= shift;
  r |= shift;
  shift = Number(v > 0xf) << 2;
  v >>= shift;
  r |= shift;
  shift = Number(v > 0x3) << 1;
  v >>= shift;
  r |= shift;
  r |= v >> 1;
  return r;
};
const dtNextPow2 = v => {
  v--;
  v |= v >> 1;
  v |= v >> 2;
  v |= v >> 4;
  v |= v >> 8;
  v |= v >> 16;
  v++;
  return v;
};

const buildTiledNavMeshRcConfig = ({
  recastConfig,
  navMeshBounds: [navMeshBoundsMin, navMeshBoundsMax]
}) => {
  //
  // Initialize build config.
  //
  const config = createRcConfig(recastConfig);
  /* grid size */
  const gridSize = calcGridSize(navMeshBoundsMin, navMeshBoundsMax, config.cs);
  config.width = gridSize.width;
  config.height = gridSize.height;
  config.minRegionArea = config.minRegionArea * config.minRegionArea; // Note: area = size*size
  config.mergeRegionArea = config.mergeRegionArea * config.mergeRegionArea; // Note: area = size*size
  config.tileSize = Math.floor(config.tileSize);
  config.borderSize = config.walkableRadius + 3; // Reserve enough padding.
  config.width = config.tileSize + config.borderSize * 2;
  config.height = config.tileSize + config.borderSize * 2;
  config.detailSampleDist = config.detailSampleDist < 0.9 ? 0 : config.cs * config.detailSampleDist;
  config.detailSampleMaxError = config.ch * config.detailSampleMaxError;
  // tile size
  const tileSize = Math.floor(config.tileSize);
  const tileWidth = Math.floor((gridSize.width + tileSize - 1) / tileSize);
  const tileHeight = Math.floor((gridSize.height + tileSize - 1) / tileSize);
  const tcs = config.tileSize * config.cs;
  /* Create dtNavMeshParams, initialise nav mesh for tiled use */
  const orig = vec3.fromArray(navMeshBoundsMin);
  // Max tiles and max polys affect how the tile IDs are caculated.
  // There are 22 bits available for identifying a tile and a polygon.
  let tileBits = Math.min(Math.floor(dtIlog2(dtNextPow2(tileWidth * tileHeight))), 14);
  if (tileBits > 14) tileBits = 14;
  const polyBits = 22 - tileBits;
  const maxTiles = 1 << tileBits;
  const maxPolysPerTile = 1 << polyBits;
  return {
    config,
    gridSize,
    tileSize,
    tileWidth,
    tileHeight,
    tcs,
    orig,
    maxTiles,
    maxPolysPerTile
  };
};
const tiledNavMeshGeneratorConfigDefaults = {
  ...recastConfigDefaults,
  chunkyTriMeshTrisPerChunk: 256,
  buildBvTree: true
};
const generateTileNavMeshData = (positions, indices, rcConfig, chunkyTriMesh, tile, options = {}, keepIntermediates = false, buildContextParam) => {
  const tileIntermediate = {
    x: tile.x,
    y: tile.y
  };
  const ownsBuildContext = !buildContextParam;
  const buildContext = buildContextParam ?? new RecastBuildContext();
  const cleanup = () => {
    if (ownsBuildContext) {
      buildContext.destroy();
    }
    if (keepIntermediates) return;
    if (tileIntermediate.compactHeightfield) {
      freeCompactHeightfield(tileIntermediate.compactHeightfield);
      tileIntermediate.compactHeightfield = undefined;
    }
    if (tileIntermediate.heightfield) {
      freeHeightfield(tileIntermediate.heightfield);
      tileIntermediate.heightfield = undefined;
    }
    if (tileIntermediate.contourSet) {
      freeContourSet(tileIntermediate.contourSet);
      tileIntermediate.contourSet = undefined;
    }
    if (tileIntermediate.polyMesh) {
      freePolyMesh(tileIntermediate.polyMesh);
      tileIntermediate.polyMesh = undefined;
    }
    if (tileIntermediate.polyMeshDetail) {
      freePolyMeshDetail(tileIntermediate.polyMeshDetail);
      tileIntermediate.polyMeshDetail = undefined;
    }
  };
  const failTileMesh = error => {
    buildContext.log(Recast.RC_LOG_ERROR, error);
    cleanup();
    return {
      success: false,
      error,
      intermediates: tileIntermediate
    };
  };
  const tileConfig = cloneRcConfig(rcConfig);
  // Expand the heightfield bounding box by border size to find the extents of geometry we need to build this tile.
  //
  // This is done in order to make sure that the navmesh tiles connect correctly at the borders,
  // and the obstacles close to the border work correctly with the dilation process.
  // No polygons (or contours) will be created on the border area.
  //
  // IMPORTANT!
  //
  //   :''''''''':
  //   : +-----+ :
  //   : |     | :
  //   : |     |<--- tile to build
  //   : |     | :
  //   : +-----+ :<-- geometry needed
  //   :.........:
  //
  // You should use this bounding box to query your input geometry.
  //
  // For example if you build a navmesh for terrain, and want the navmesh tiles to match the terrain tile size
  // you will need to pass in data from neighbour terrain tiles too! In a simple case, just pass in all the 8 neighbours,
  // or use the bounding box below to only pass in a sliver of each of the 8 neighbours.
  const expandedTileBoundsMin = [...tile.bmin];
  const expandedTileBoundsMax = [...tile.bmax];
  expandedTileBoundsMin[0] -= tileConfig.borderSize * tileConfig.cs;
  expandedTileBoundsMin[2] -= tileConfig.borderSize * tileConfig.cs;
  expandedTileBoundsMax[0] += tileConfig.borderSize * tileConfig.cs;
  expandedTileBoundsMax[2] += tileConfig.borderSize * tileConfig.cs;
  tileConfig.set_bmin(0, expandedTileBoundsMin[0]);
  tileConfig.set_bmin(1, expandedTileBoundsMin[1]);
  tileConfig.set_bmin(2, expandedTileBoundsMin[2]);
  tileConfig.set_bmax(0, expandedTileBoundsMax[0]);
  tileConfig.set_bmax(1, expandedTileBoundsMax[1]);
  tileConfig.set_bmax(2, expandedTileBoundsMax[2]);
  // Reset build timer
  buildContext.resetTimers();
  // Start the build process
  buildContext.startTimer(Recast.RC_TIMER_TOTAL);
  buildContext.log(Recast.RC_LOG_PROGRESS, `Building tile at x: ${tile.x}, y: ${tile.y}`);
  buildContext.log(Recast.RC_LOG_PROGRESS, ` - ${tileConfig.width} x ${tileConfig.height} cells`);
  buildContext.log(Recast.RC_LOG_PROGRESS, ` - ${positions.size / 3 / 1000}K verts, ${indices.size / 3 / 1000}K tris`);
  // Allocate voxel heightfield where we rasterize our input data to.
  const heightfield = allocHeightfield();
  tileIntermediate.heightfield = heightfield;
  if (!createHeightfield(buildContext, heightfield, tileConfig.width, tileConfig.height, expandedTileBoundsMin, expandedTileBoundsMax, tileConfig.cs, tileConfig.ch)) {
    return failTileMesh('Could not create heightfield');
  }
  const tbmin = [expandedTileBoundsMin[0], expandedTileBoundsMin[2]];
  const tbmax = [expandedTileBoundsMax[0], expandedTileBoundsMax[2]];
  // TODO: Make grow when returning too many items.
  const maxChunkIds = 512;
  const chunkIdsArray = new ChunkIdsArray();
  chunkIdsArray.resize(maxChunkIds);
  const nChunksOverlapping = chunkyTriMesh.getChunksOverlappingRect(tbmin, tbmax, chunkIdsArray, maxChunkIds);
  if (nChunksOverlapping === 0) {
    chunkIdsArray.destroy();
    cleanup();
    return {
      success: true,
      intermediates: tileIntermediate
    };
  }
  for (let i = 0; i < nChunksOverlapping; ++i) {
    const nodeId = chunkIdsArray.get(i);
    const node = chunkyTriMesh.nodes(nodeId);
    const nNodeTris = node.n;
    const nodeTrianglesArray = chunkyTriMesh.getNodeTris(nodeId);
    const triangleAreasArray = new TriangleAreasArray();
    triangleAreasArray.resize(nNodeTris);
    // Find triangles which are walkable based on their slope and rasterize them.
    // If your input data is multiple meshes, you can transform them here, calculate
    // the are type for each of the meshes and rasterize them.
    markWalkableTriangles(buildContext, tileConfig.walkableSlopeAngle, positions, indices.size, nodeTrianglesArray, nNodeTris, triangleAreasArray);
    const success = rasterizeTriangles(buildContext, positions, indices.size, nodeTrianglesArray, triangleAreasArray, nNodeTris, heightfield, tileConfig.walkableClimb);
    nodeTrianglesArray.destroy();
    triangleAreasArray.destroy();
    if (!success) {
      chunkIdsArray.destroy();
      return failTileMesh('Could not rasterize triangles');
    }
  }
  chunkIdsArray.destroy();
  // Once all geometry is rasterized, we do initial pass of filtering to
  // remove unwanted overhangs caused by the conservative rasterization
  // as well as filter spans where the character cannot possibly stand.
  filterLowHangingWalkableObstacles(buildContext, tileConfig.walkableClimb, heightfield);
  filterLedgeSpans(buildContext, tileConfig.walkableHeight, tileConfig.walkableClimb, heightfield);
  filterWalkableLowHeightSpans(buildContext, tileConfig.walkableHeight, heightfield);
  // Compact the heightfield so that it is faster to handle from now on.
  // This will result more cache coherent data as well as the neighbours
  // between walkable cells will be calculated.
  const compactHeightfield = allocCompactHeightfield();
  tileIntermediate.compactHeightfield = compactHeightfield;
  if (!buildCompactHeightfield(buildContext, tileConfig.walkableHeight, tileConfig.walkableClimb, heightfield, compactHeightfield)) {
    return failTileMesh('Could not build compact heightfield');
  }
  if (!keepIntermediates) {
    freeHeightfield(tileIntermediate.heightfield);
    tileIntermediate.heightfield = undefined;
  }
  // Erode the walkable area by agent radius
  if (!erodeWalkableArea(buildContext, tileConfig.walkableRadius, compactHeightfield)) {
    return failTileMesh('Could not erode walkable area');
  }
  // (Optional) Mark areas
  // CROWDLINE: the caller marks areas (e.g. doorways) here.
  if (options.markAreas) options.markAreas(buildContext, compactHeightfield);
  // Prepare for region partitioning, by calculating Distance field along the walkable surface.
  if (!buildDistanceField(buildContext, compactHeightfield)) {
    return failTileMesh('Failed to build distance field');
  }
  // Partition the walkable surface into simple regions without holes.
  if (!buildRegions(buildContext, compactHeightfield, tileConfig.borderSize, tileConfig.minRegionArea, tileConfig.mergeRegionArea)) {
    return failTileMesh('Failed to build regions');
  }
  //
  // Trace and simplify region contours.
  //
  const contourSet = allocContourSet();
  tileIntermediate.contourSet = contourSet;
  if (!buildContours(buildContext, compactHeightfield, tileConfig.maxSimplificationError, tileConfig.maxEdgeLen, contourSet, Recast.RC_CONTOUR_TESS_WALL_EDGES)) {
    return failTileMesh('Failed to create contours');
  }
  //
  // Build polygons mesh from contours.
  //
  const polyMesh = allocPolyMesh();
  tileIntermediate.polyMesh = polyMesh;
  if (!buildPolyMesh(buildContext, contourSet, tileConfig.maxVertsPerPoly, polyMesh)) {
    return failTileMesh('Failed to triangulate contours');
  }
  //
  // Create detail mesh which allows to access approximate height on each polygon.
  //
  const polyMeshDetail = allocPolyMeshDetail();
  tileIntermediate.polyMeshDetail = polyMeshDetail;
  if (!buildPolyMeshDetail(buildContext, polyMesh, compactHeightfield, tileConfig.detailSampleDist, tileConfig.detailSampleMaxError, polyMeshDetail)) {
    return failTileMesh('Failed to build detail mesh');
  }
  if (!keepIntermediates) {
    freeCompactHeightfield(compactHeightfield);
    tileIntermediate.compactHeightfield = undefined;
    freeContourSet(contourSet);
    tileIntermediate.contourSet = undefined;
  }
  // Update poly flags from areas.
  for (let i = 0; i < polyMesh.npolys(); i++) {
    if (polyMesh.areas(i) === Recast.RC_WALKABLE_AREA) {
      polyMesh.setAreas(i, 0);
    }
    // CROWDLINE: marked areas stay walkable, with their area id in the flags above bit 0.
    const area = polyMesh.areas(i);
    polyMesh.setFlags(i, area === 0 ? 1 : 1 | (area << 1));
  }
  const navMeshCreateParams = new NavMeshCreateParams();
  navMeshCreateParams.setPolyMeshCreateParams(polyMesh);
  navMeshCreateParams.setPolyMeshDetailCreateParams(polyMeshDetail);
  navMeshCreateParams.setWalkableHeight(tileConfig.walkableHeight * tileConfig.ch);
  navMeshCreateParams.setWalkableRadius(tileConfig.walkableRadius * tileConfig.cs);
  navMeshCreateParams.setWalkableClimb(tileConfig.walkableClimb * tileConfig.ch);
  navMeshCreateParams.setCellSize(tileConfig.cs);
  navMeshCreateParams.setCellHeight(tileConfig.ch);
  navMeshCreateParams.setBuildBvTree(options.buildBvTree ?? tiledNavMeshGeneratorConfigDefaults.buildBvTree);
  if (options.offMeshConnections) {
    navMeshCreateParams.setOffMeshConnections(options.offMeshConnections);
  }
  navMeshCreateParams.setTileX(tile.x);
  navMeshCreateParams.setTileY(tile.y);
  const createNavMeshDataResult = createNavMeshData(navMeshCreateParams);
  navMeshCreateParams.destroy();
  if (!createNavMeshDataResult.success) {
    return failTileMesh('Failed to create Detour navmesh data');
  }
  buildContext.log(Recast.RC_LOG_PROGRESS, `>> Polymesh: ${polyMesh.nverts()} vertices  ${polyMesh.npolys()} polygons`);
  cleanup();
  return {
    success: true,
    data: createNavMeshDataResult.navMeshData,
    intermediates: tileIntermediate
  };
};
/**
 * Builds a Tiled NavMesh
 * @param positions a flat array of positions
 * @param indices a flat array of indices
 * @param navMeshGeneratorConfig optional configuration for the NavMesh generator
 * @param keepIntermediates if true intermediates will be returned
 */
const generateTiledNavMesh = (positions, indices, navMeshGeneratorConfig = {}, keepIntermediates = false) => {
  if (!Raw.Module) {
    throw new Error('"init" must be called before using any recast-navigation-js APIs. See: https://github.com/isaac-mason/recast-navigation-js?tab=readme-ov-file#initialization');
  }
  const buildContext = new RecastBuildContext();
  const intermediates = {
    type: 'tiled',
    buildContext,
    chunkyTriMesh: undefined,
    tileIntermediates: []
  };
  const navMesh = new NavMesh();
  /* input geometry */
  const vertices = positions;
  const verticesArray = new VerticesArray();
  verticesArray.copy(vertices);
  const triangles = indices;
  const numTriangles = indices.length / 3;
  const trianglesArray = new TrianglesArray();
  trianglesArray.copy(triangles);
  const cleanup = () => {
    verticesArray.destroy();
    trianglesArray.destroy();
    if (keepIntermediates) return;
    if (intermediates.chunkyTriMesh) {
      intermediates.chunkyTriMesh.destroy();
      intermediates.chunkyTriMesh = undefined;
    }
    buildContext.destroy();
  };
  const fail = error => {
    cleanup();
    navMesh.destroy();
    return {
      success: false,
      navMesh: undefined,
      intermediates,
      error
    };
  };
  //
  // Initialize build config.
  //
  const generatorConfig = {
    ...tiledNavMeshGeneratorConfigDefaults,
    ...navMeshGeneratorConfig
  };
  let bbMin;
  let bbMax;
  if (navMeshGeneratorConfig.bounds) {
    bbMin = navMeshGeneratorConfig.bounds[0];
    bbMax = navMeshGeneratorConfig.bounds[1];
  } else {
    const boundingBox = getBoundingBox(positions, indices);
    bbMin = boundingBox.bbMin;
    bbMax = boundingBox.bbMax;
  }
  const {
    config: rcConfig,
    tileWidth,
    tileHeight,
    tcs,
    orig,
    maxTiles,
    maxPolysPerTile
  } = buildTiledNavMeshRcConfig({
    recastConfig: generatorConfig,
    navMeshBounds: [bbMin, bbMax]
  });
  const navMeshParams = NavMeshParams.create({
    orig,
    tileWidth: generatorConfig.tileSize * generatorConfig.cs,
    tileHeight: generatorConfig.tileSize * generatorConfig.cs,
    maxTiles,
    maxPolys: maxPolysPerTile
  });
  if (!navMesh.initTiled(navMeshParams)) {
    return fail('Could not init nav mesh for tiled use');
  }
  /* create chunky tri mesh */
  const chunkyTriMesh = new RecastChunkyTriMesh();
  intermediates.chunkyTriMesh = chunkyTriMesh;
  if (!chunkyTriMesh.init(verticesArray, trianglesArray, numTriangles, generatorConfig.chunkyTriMeshTrisPerChunk)) {
    return fail('Failed to build chunky triangle mesh');
  }
  buildContext.startTimer(Recast.RC_TIMER_TEMP);
  const lastBuiltTileBmin = [0, 0, 0];
  const lastBuiltTileBmax = [0, 0, 0];
  for (let y = 0; y < tileHeight; y++) {
    for (let x = 0; x < tileWidth; x++) {
      lastBuiltTileBmin[0] = bbMin[0] + x * tcs;
      lastBuiltTileBmin[1] = bbMin[1];
      lastBuiltTileBmin[2] = bbMin[2] + y * tcs;
      lastBuiltTileBmax[0] = bbMin[0] + (x + 1) * tcs;
      lastBuiltTileBmax[1] = bbMax[1];
      lastBuiltTileBmax[2] = bbMin[2] + (y + 1) * tcs;
      const tile = {
        x,
        y,
        bmin: lastBuiltTileBmin,
        bmax: lastBuiltTileBmax
      };
      const generatorOptions = {
        offMeshConnections: generatorConfig.offMeshConnections,
        buildBvTree: generatorConfig.buildBvTree,
        markAreas: navMeshGeneratorConfig.markAreas // CROWDLINE
      };
      const result = generateTileNavMeshData(verticesArray, trianglesArray, rcConfig, chunkyTriMesh, tile, generatorOptions, keepIntermediates, buildContext);
      intermediates.tileIntermediates.push(result.intermediates);
      if (result.success && result.data) {
        navMesh.removeTile(navMesh.getTileRefAt(x, y, 0));
        const addTileResult = navMesh.addTile(result.data, Detour.DT_TILE_FREE_DATA, 0);
        if (statusFailed(addTileResult.status)) {
          buildContext.log(Recast.RC_LOG_WARNING, `Failed to add tile to nav mesh tx: ${x}, ty: ${y}, status: ${statusToReadableString(addTileResult.status)} (${addTileResult.status})`);
          result.data.destroy();
        }
      }
    }
  }
  buildContext.stopTimer(Recast.RC_TIMER_TEMP);
  cleanup();
  return {
    success: true,
    navMesh,
    intermediates
  };
};

export { generateTiledNavMesh };
