package models.label

import util.SidewalkSpec

/** The Label Map's view parser (#6150): what a typed or edited link resolves to. */
class LabelMapViewSpec extends SidewalkSpec {

  "LabelMapView.fromParam" should {
    "read a view in any case and with surrounding space" in {
      LabelMapView.fromParam(Some("progress")) mustBe LabelMapView.Progress
      LabelMapView.fromParam(Some(" Progress ")) mustBe LabelMapView.Progress
      LabelMapView.fromParam(Some("LABELS")) mustBe LabelMapView.Labels
    }

    "open on the labels for a missing or unknown view" in {
      LabelMapView.fromParam(None) mustBe LabelMapView.Labels
      LabelMapView.fromParam(Some("")) mustBe LabelMapView.Labels
      LabelMapView.fromParam(Some("choropleth")) mustBe LabelMapView.Labels
    }
  }

  "LabelMapView.effective" should {
    "keep the requested view on an ordinary link" in {
      LabelMapView.effective(LabelMapView.Progress, hasLabelId = false, hasRoutes = false) mustBe LabelMapView.Progress
      LabelMapView.effective(LabelMapView.Labels, hasLabelId = false, hasRoutes = false) mustBe LabelMapView.Labels
    }

    "open on the labels for a link to one label or to routes" in {
      LabelMapView.effective(LabelMapView.Progress, hasLabelId = true, hasRoutes = false) mustBe LabelMapView.Labels
      LabelMapView.effective(LabelMapView.Progress, hasLabelId = false, hasRoutes = true) mustBe LabelMapView.Labels
    }
  }

  "Each view" should {
    "default to street states the sidebar has a row for" in {
      val rows = Set("audited", "outdated", "unaudited")
      for (view <- LabelMapView.values) {
        view.defaultStreets must not be empty
        rows must contain allElementsOf view.defaultStreets
      }
    }

    "show the streets left to do in Progress from further out than in Labels" in {
      LabelMapView.Progress.streetsFromZoom must be < LabelMapView.Labels.streetsFromZoom
    }
  }
}
