from math import cos, sin, pi
from pathlib import Path
import bpy
from mathutils import Vector

output = Path.cwd()
bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
scene = bpy.context.scene


def material(name, color, metallic=0, roughness=.35, glow=0):
    mat = bpy.data.materials.new(name)
    mat.diffuse_color = (*color, 1)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Emission Color"].default_value = (*color, 1)
    shader.inputs["Emission Strength"].default_value = glow
    return mat


def rounded(name, x, y, z, width, height, depth, radius, finish, bevel):
    corners = ((1, 1, 0), (-1, 1, 90), (-1, -1, 180), (1, -1, 270))
    outline = []
    for sx, sy, angle in corners:
        center_x = sx * (width / 2 - radius)
        center_y = sy * (height / 2 - radius)
        for i in range(13):
            t = (angle + i * 7.5) * pi / 180
            outline.append((center_x + radius * cos(t), center_y + radius * sin(t)))
    sides = len(outline)
    mesh = bpy.data.meshes.new(name)
    vertices = [(px, py, pz) for pz in (-depth / 2, depth / 2) for px, py in outline]
    faces = [tuple(reversed(range(sides))), tuple(range(sides, sides * 2))]
    for i in range(sides):
        j = (i + 1) % sides
        faces.append((i, j, j + sides, i + sides))
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = (x, y, z)
    scene.collection.objects.link(obj)
    mesh.materials.append(finish)
    modifier = obj.modifiers.new("Soft edge", "BEVEL")
    modifier.width = bevel
    modifier.segments = 4
    modifier.harden_normals = True
    normals = obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
    normals.keep_sharp = True
    return obj


def wire(name, coords, finish):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth = .105
    curve.bevel_resolution = 5
    curve.use_fill_caps = True
    spline = curve.splines.new("BEZIER")
    spline.bezier_points.add(len(coords) - 1)
    for point, coord in zip(spline.bezier_points, coords):
        point.co = coord
        point.handle_left_type = "AUTO"
        point.handle_right_type = "AUTO"
    obj = bpy.data.objects.new(name, curve)
    scene.collection.objects.link(obj)
    curve.materials.append(finish)


def softbox(name, where, power, size, tint):
    lamp = bpy.data.lights.new(name, "AREA")
    lamp.energy = power
    lamp.shape = "DISK"
    lamp.size = size
    lamp.color = tint
    obj = bpy.data.objects.new(name, lamp)
    scene.collection.objects.link(obj)
    obj.location = where
    obj.rotation_euler = (-obj.location).to_track_quat("-Z", "Y").to_euler()


indigo = material("Midnight indigo enamel", (.020, .033, .115), .50, .26)
lip = material("Ultramarine bevel", (.057, .104, .31), .54, .24)
silver = material("Satin silver", (.57, .70, .83), .67, .27)
frost = material("Glazed porcelain", (.75, .86, 1.0), .28, .23)
navy = material("Inset blue", (.024, .061, .206), .39, .25)
signal = material("Ice blue connector", (.29, .56, .97), .31, .29, .24)
led = material("Pale cyan indicator", (.23, .79, .96), .18, .24, .45)

rounded("Icon tile", 0, 0, -.16, 8.85, 8.85, .56, 1.77, indigo, .15)
rounded("Polished top", 0, 0, .13, 8.65, 8.65, .20, 1.69, lip, .075)
rounded("Enamel face", 0, 0, .205, 8.42, 8.42, .075, 1.58, indigo, .032)

for side in (-1, 1):
    x = side * 2.08
    wire("Network link", [(0, -.65, .37), (0, .29, .37),
         (side * .62, .76, .37), (side * 1.61, .76, .37), (x, 1.22, .37)], signal)
    rounded("Client frame", x, 1.93, .57, 2.36, 1.8, .63, .37, silver, .09)
    rounded("Client glass", x, 1.93, .90, 2.16, 1.57, .16, .32, frost, .072)
    rounded("Client display", x, 2.10, 1.00, 1.44, .75, .06, .16, navy, .026)
    rounded("Client activity", x + .36, 2.10, 1.041, .29, .24, .043, .115, led, .018)
    rounded("Client foot", x, 1.44, 1.01, .61, .11, .047, .052, signal, .018)

rounded("Server fin", 0, -1.79, .50, 4.65, 2.36, .44, .50, navy, .115)
rounded("Silver server", 0, -1.68, .80, 4.56, 2.27, .73, .47, silver, .12)
rounded("Glass server lid", 0, -1.64, 1.173, 4.31, 2.01, .15, .41, frost, .07)
rounded("Server inset", 0, -1.60, 1.264, 3.65, 1.31, .073, .28, navy, .031)
for stack, y in enumerate((-1.87, -1.39)):
    rounded("Storage bay", -.38, y, 1.329, 2.00, .205, .044, .101, signal, .018)
    rounded("Activity indicator", 1.12, y, 1.333, .28, .21, .051, .10, led, .019)

softbox("Key", (-4.2, 1.8, 11), 1250, 6.3, (.75, .86, 1))
softbox("Fill", (6, -3.4, 8), 1050, 5.2, (.62, .76, 1))
softbox("Rim", (2.5, 6, 6.2), 925, 4.0, (.84, .83, 1))
scene.world.color = (.19, .21, .27)

camera = bpy.data.objects.new("Camera", bpy.data.cameras.new("Icon camera"))
scene.collection.objects.link(camera)
camera.location = (0, -4.5, 18)
camera.rotation_euler = (Vector((0, .10, .25)) - camera.location).to_track_quat("-Z", "Y").to_euler()
camera.data.type = "ORTHO"
camera.data.ortho_scale = 10.1
scene.camera = camera

scene.render.engine = "CYCLES"
scene.cycles.samples = 32
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.render.resolution_x = 1024
scene.render.resolution_y = 1024
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"
scene.view_settings.view_transform = "AgX"
scene.render.filepath = "//Portside icon.png"

for screen in bpy.data.screens:
    for area in screen.areas:
        if area.type == "VIEW_3D":
            space = area.spaces.active
            space.region_3d.view_perspective = "CAMERA"
            space.shading.color_type = "MATERIAL"
bpy.context.preferences.filepaths.save_version = 0
target = output / "design" / "Portside icon.blend"
bpy.ops.wm.save_as_mainfile(filepath=str(target))
bpy.ops.render.render(write_still=True)
