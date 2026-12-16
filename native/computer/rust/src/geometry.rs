//! Exact coordinate mapping between model-visible image space and native pixel space.
//!
//! WHY THIS RULE IS PINNED BIT-FOR-BIT:
//! The evaluation protocol (`local_operator/evaluation/protocol.py`) and every
//! native companion host MUST agree on edge-pixel mapping so that clicking the
//! rightmost/bottommost pixel (`mv - 1`) always lands on `nat - 1` rather than
//! truncating inward by `scale - 1` pixels, while interior points use integer
//! floor division `(c * nat) / mv`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FrameSize {
    pub width: i64,
    pub height: i64,
    pub origin: String,
    pub unit: String,
}

impl FrameSize {
    pub fn pixels(width: i64, height: i64) -> Self {
        Self {
            width,
            height,
            origin: "top_left".to_string(),
            unit: "pixel".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FrameGeometry {
    pub native: FrameSize,
    pub model_visible: FrameSize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GeometryError {
    InvalidDimensions { axis: &'static str, mv: i64, nat: i64 },
    OutOfBounds { axis: &'static str, coord: i64, limit: i64 },
}

impl std::fmt::Display for GeometryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GeometryError::InvalidDimensions { axis, mv, nat } => {
                write!(f, "invalid {axis} frame dimensions: model_visible={mv}, native={nat}")
            }
            GeometryError::OutOfBounds { axis, coord, limit } => {
                write!(f, "{axis} coordinate {coord} is out of bounds [0, {})", limit)
            }
        }
    }
}

impl std::error::Error for GeometryError {}

/// Map a single model-visible pixel coordinate `c` in `0..mv` to native space `0..nat`.
///
/// Exact rule:
/// - Reject `mv <= 0` or `nat <= 0`
/// - Reject `c < 0` or `c >= mv`
/// - If `c == 0`: `0`
/// - Else if `c == mv - 1`: `nat - 1`
/// - Else: `(c * nat) / mv` (integer floor division for non-negative inputs)
pub fn map_axis_coord(
    axis: &'static str,
    c: i64,
    mv: i64,
    nat: i64,
) -> Result<i64, GeometryError> {
    if mv <= 0 || nat <= 0 {
        return Err(GeometryError::InvalidDimensions { axis, mv, nat });
    }
    if c < 0 || c >= mv {
        return Err(GeometryError::OutOfBounds {
            axis,
            coord: c,
            limit: mv,
        });
    }
    if c == 0 {
        Ok(0)
    } else if c == mv - 1 {
        Ok(nat - 1)
    } else {
        // Use i128 intermediate so arbitrarily large valid frame sizes cannot overflow.
        Ok(((c as i128) * (nat as i128) / (mv as i128)) as i64)
    }
}

impl FrameGeometry {
    pub fn new(native_w: i64, native_h: i64, mv_w: i64, mv_h: i64) -> Self {
        Self {
            native: FrameSize::pixels(native_w, native_h),
            model_visible: FrameSize::pixels(mv_w, mv_h),
        }
    }

    pub fn map_point(&self, x: i64, y: i64) -> Result<(i64, i64), GeometryError> {
        let nx = map_axis_coord("x", x, self.model_visible.width, self.native.width)?;
        let ny = map_axis_coord("y", y, self.model_visible.height, self.native.height)?;
        Ok((nx, ny))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_vectors_800x500_to_1600x1000() {
        let geom = FrameGeometry::new(1600, 1000, 800, 500);
        assert_eq!(geom.map_point(0, 0).unwrap(), (0, 0));
        assert_eq!(geom.map_point(400, 250).unwrap(), (800, 500));
        assert_eq!(geom.map_point(798, 498).unwrap(), (1596, 996));
        // Critical edge pin: bottom-right model-visible pixel reaches bottom-right native pixel.
        assert_eq!(geom.map_point(799, 499).unwrap(), (1599, 999));
    }

    #[test]
    fn rejects_out_of_bounds_and_invalid_dimensions() {
        let geom = FrameGeometry::new(1600, 1000, 800, 500);
        assert!(matches!(
            geom.map_point(-1, 0),
            Err(GeometryError::OutOfBounds { axis: "x", .. })
        ));
        assert!(matches!(
            geom.map_point(800, 0),
            Err(GeometryError::OutOfBounds { axis: "x", .. })
        ));
        assert!(matches!(
            geom.map_point(0, -1),
            Err(GeometryError::OutOfBounds { axis: "y", .. })
        ));
        assert!(matches!(
            geom.map_point(0, 500),
            Err(GeometryError::OutOfBounds { axis: "y", .. })
        ));
        let bad = FrameGeometry::new(0, 100, 100, 100);
        assert!(matches!(
            bad.map_point(0, 0),
            Err(GeometryError::InvalidDimensions { axis: "x", .. })
        ));
    }

    #[test]
    fn single_pixel_maps_to_origin() {
        let geom = FrameGeometry::new(1920, 1080, 1, 1);
        assert_eq!(geom.map_point(0, 0).unwrap(), (0, 0));
    }
}
