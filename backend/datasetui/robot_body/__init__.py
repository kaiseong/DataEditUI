"""State-driven robot body masks for the segmentation tab.

Layers (a module imports from the lines above it and from its own line; detect
also reads episode, inside one function):
  errors, profiles, kinematics              pure python / numpy, safe for the API image
  urdf, render, lut, fuse, fit, body_check  worker-side numerics (trimesh, open3d, scipy imported lazily)
  detect                                    SAM 3 image-mode "robotic arm" detector (torch, GPU)
  calibration, episode                      the calibration job and the per-object tracker
  view                                      the 3D view of an episode (API image)

HTTP routes: datasetui.api.robot_body.
"""
